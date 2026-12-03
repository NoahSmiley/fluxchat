//! Media Foundation hardware encoders (the GPU vendor's encoder MFT: NVIDIA, AMD, Intel) for
//! H.264, HEVC and AV1, fed D3D11 textures through an `IMFDXGIDeviceManager` on the shared
//! device so input never leaves the GPU.
//!
//! Hardware MFTs are asynchronous: they ask for input (`METransformNeedInput`) and announce
//! output (`METransformHaveOutput`) as events. The session runs on its own thread (MMCSS
//! "Capture") that owns the MFT and serialises everything through one channel: frames from
//! `encode`, rate changes, and MF events forwarded by an `IMFAsyncCallback`. So a finished frame
//! is delivered the moment it's ready, never held behind a wait for the next input.
//!
//! Low latency: `CODECAPI_AVLowLatencyMode`, no B-frames, CBR, a long GOP with keyframes forced
//! on demand (`CODECAPI_AVEncVideoForceKeyFrame`), bitrate changed live
//! (`CODECAPI_AVEncCommonMeanBitRate`) without touching the session.

use std::collections::VecDeque;
use std::mem::ManuallyDrop;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::Instant;

use windows::core::{implement, Interface, Ref, GUID, HRESULT, PWSTR};
use windows::Win32::Foundation::{E_NOTIMPL, VARIANT_BOOL};
use windows::Win32::Graphics::Direct3D11::ID3D11Texture2D;
use windows::Win32::Media::MediaFoundation::{
    eAVEncAV1VProfile_Main_420_8, eAVEncCommonRateControlMode_CBR, eAVEncH264VProfile_High,
    eAVEncH265VProfile_Main_420_8, CODECAPI_AVEncCommonMeanBitRate,
    CODECAPI_AVEncCommonRateControlMode, CODECAPI_AVEncMPVDefaultBPictureCount,
    CODECAPI_AVEncMPVGOPSize, CODECAPI_AVEncVideoForceKeyFrame, CODECAPI_AVLowLatencyMode,
    ICodecAPI, IMF2DBuffer, IMFActivate, IMFAsyncCallback, IMFAsyncCallback_Impl, IMFAsyncResult,
    IMFAttributes, IMFDXGIBuffer, IMFDXGIDeviceManager, IMFMediaEventGenerator, IMFMediaType,
    IMFSample, IMFShutdown, IMFTransform, IMFVideoSampleAllocatorEx, MEError,
    METransformHaveOutput, METransformNeedInput, MFCreateAttributes, MFCreateDXGIDeviceManager,
    MFCreateDXGISurfaceBuffer, MFCreateMediaType, MFCreateMemoryBuffer, MFCreateSample,
    MFCreateVideoSampleAllocatorEx, MFMediaType_Video, MFNominalRange_16_235,
    MFSampleExtension_CleanPoint, MFShutdown, MFStartup, MFTEnum2, MFTEnumEx,
    MFT_ENUM_HARDWARE_VENDOR_ID_Attribute, MFT_FRIENDLY_NAME_Attribute, MFVideoFormat_AV1,
    MFVideoFormat_H264, MFVideoFormat_HEVC, MFVideoFormat_NV12, MFVideoInterlace_Progressive,
    MFVideoPrimaries_BT709, MFVideoTransFunc_709, MFVideoTransferMatrix_BT709, MFSTARTUP_LITE,
    MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_ADAPTER_LUID, MFT_ENUM_FLAG_HARDWARE,
    MFT_ENUM_FLAG_SORTANDFILTER, MFT_MESSAGE_COMMAND_FLUSH, MFT_MESSAGE_NOTIFY_BEGIN_STREAMING,
    MFT_MESSAGE_NOTIFY_START_OF_STREAM, MFT_MESSAGE_SET_D3D_MANAGER, MFT_OUTPUT_DATA_BUFFER,
    MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES, MFT_OUTPUT_STREAM_PROVIDES_SAMPLES,
    MFT_REGISTER_TYPE_INFO, MF_E_NOTACCEPTING, MF_E_SHUTDOWN, MF_E_TRANSFORM_NEED_MORE_INPUT,
    MF_E_TRANSFORM_STREAM_CHANGE, MF_LOW_LATENCY, MF_MT_AVG_BITRATE, MF_MT_FRAME_RATE,
    MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE, MF_MT_MPEG2_PROFILE,
    MF_MT_MPEG_SEQUENCE_HEADER, MF_MT_PIXEL_ASPECT_RATIO, MF_MT_SUBTYPE, MF_MT_TRANSFER_FUNCTION,
    MF_MT_VIDEO_NOMINAL_RANGE, MF_MT_VIDEO_PRIMARIES, MF_MT_YUV_MATRIX, MF_TRANSFORM_ASYNC,
    MF_TRANSFORM_ASYNC_UNLOCK, MF_VERSION,
};
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::Variant::{VARIANT, VT_BOOL, VT_UI4};

use super::bitstream::Normalizer;
use super::device::{Ctx, Gpu};
use super::input::InputStage;
use super::stats::StatsWindow;
use super::texture::Surface;
use super::thread::{Com, Mmcss};
use crate::{
    Codec, EncodedFrame, EncodedSink, Encoder, EncoderConfig, EncoderStats, Frame, Result,
    StreamError,
};

/// Frames waiting for the encoder to ask for input. Beyond this the oldest is dropped (and
/// counted): queueing more would only add latency.
const QUEUE_MAX: usize = 3;
/// Frames in a row the session may fail to take before `encode` reports it broken (about half a
/// second at 60 fps), so the caller can open another session rather than stream nothing.
const MAX_CONSECUTIVE_FAILURES: u32 = 30;

pub(crate) struct MfEncoder {
    tx: Sender<Msg>,
    thread: Option<JoinHandle<()>>,
    shared: Arc<Shared>,
    name: String,
}

#[derive(Default)]
struct Shared {
    stats: Mutex<StatsWindow>,
    failed: Mutex<Option<String>>,
}

enum Msg {
    Frame {
        surface: Surface,
        timestamp_us: i64,
        keyframe: bool,
        submitted: Instant,
    },
    Event {
        kind: i32,
        status: HRESULT,
    },
    PumpFailed(HRESULT),
    Rate {
        bitrate: u64,
        fps: u32,
    },
    Stop,
}

impl MfEncoder {
    pub(crate) fn new(gpu: &Arc<Gpu>, config: &EncoderConfig, out: EncodedSink) -> Result<Self> {
        let (tx, rx) = mpsc::channel::<Msg>();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<String>>();
        let shared = Arc::new(Shared::default());
        let (gpu, config, pump_tx, thread_shared) =
            (gpu.clone(), config.clone(), tx.clone(), shared.clone());
        let thread = std::thread::Builder::new()
            .name("flux-encode-mf".into())
            .spawn(move || {
                let _com = Com::init();
                let _mmcss = Mmcss::join("Capture");
                let _mf = MfRuntime::start();
                match Session::open(&gpu, &config, pump_tx) {
                    Ok(session) => {
                        let _ = ready_tx.send(Ok(session.name.clone()));
                        session.run(rx, out, &thread_shared);
                    }
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                    }
                }
            })
            .map_err(|e| StreamError::Platform(format!("encoder thread: {e}")))?;
        match ready_rx.recv() {
            Ok(Ok(name)) => Ok(Self {
                tx,
                thread: Some(thread),
                shared,
                name,
            }),
            Ok(Err(e)) => {
                let _ = thread.join();
                Err(e)
            }
            Err(_) => {
                let _ = thread.join();
                Err(StreamError::Platform(
                    "encoder thread exited during setup".into(),
                ))
            }
        }
    }
}

impl Encoder for MfEncoder {
    fn encode(&mut self, frame: &Frame, force_keyframe: bool) -> Result<()> {
        if let Some(e) = self
            .shared
            .failed
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
        {
            return Err(StreamError::Platform(e));
        }
        self.shared
            .stats
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .frame_in();
        self.tx
            .send(Msg::Frame {
                surface: frame.surface.clone(),
                timestamp_us: frame.timestamp_us,
                keyframe: force_keyframe,
                submitted: Instant::now(),
            })
            .map_err(|_| StreamError::Platform("encoder stopped".into()))
    }

    fn set_rate(&mut self, bitrate_bps: u64, fps: u32) -> Result<()> {
        self.tx
            .send(Msg::Rate {
                bitrate: bitrate_bps,
                fps: fps.max(1),
            })
            .map_err(|_| StreamError::Platform("encoder stopped".into()))
    }

    fn stats(&self) -> EncoderStats {
        self.shared
            .stats
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .snapshot(Instant::now())
    }

    fn name(&self) -> String {
        self.name.clone()
    }
}

impl Drop for MfEncoder {
    fn drop(&mut self) {
        let _ = self.tx.send(Msg::Stop);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// MFStartup / MFShutdown for the encoder thread (reference counted by Media Foundation).
struct MfRuntime(bool);

impl MfRuntime {
    fn start() -> Self {
        // SAFETY: MFStartup is reference counted and balanced in Drop.
        Self(unsafe { MFStartup(MF_VERSION, MFSTARTUP_LITE) }.is_ok())
    }
}

impl Drop for MfRuntime {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: balances the successful MFStartup.
            let _ = unsafe { MFShutdown() };
        }
    }
}

/// Forwards each MF event to the session thread. One `BeginGetEvent` is outstanding at a time;
/// the session re-arms after handling each event.
#[implement(IMFAsyncCallback)]
struct EventPump {
    generator: IMFMediaEventGenerator,
    tx: Sender<Msg>,
}

impl IMFAsyncCallback_Impl for EventPump_Impl {
    fn GetParameters(&self, _flags: *mut u32, _queue: *mut u32) -> windows::core::Result<()> {
        // Default work queue and behaviour.
        Err(E_NOTIMPL.into())
    }

    fn Invoke(&self, result: Ref<IMFAsyncResult>) -> windows::core::Result<()> {
        // SAFETY: completes the BeginGetEvent this callback was registered with.
        let msg = match unsafe { self.generator.EndGetEvent(result.ok()?) } {
            // SAFETY: plain getters on the event just returned.
            Ok(event) => unsafe {
                Msg::Event {
                    kind: event.GetType().unwrap_or(MEError.0 as u32) as i32,
                    status: event.GetStatus().unwrap_or(HRESULT(0)),
                }
            },
            Err(e) => Msg::PumpFailed(e.code()),
        };
        let _ = self.tx.send(msg);
        Ok(())
    }
}

/// An encoder MFT that opened, configured and streaming.
struct Session {
    activate: IMFActivate,
    transform: IMFTransform,
    codec_api: ICodecAPI,
    generator: IMFMediaEventGenerator,
    pump: IMFAsyncCallback,
    manager: IMFDXGIDeviceManager,
    input_type: IMFMediaType,
    /// Set once the MFT has refused our own textures: frames are copied into its samples.
    copy_input: Option<CopyInput>,
    gpu: Arc<Gpu>,
    provides_samples: bool,
    output_buffer_size: u32,
    config: EncoderConfig,
    /// The frame rate in the media type; rate control budgets per frame from it.
    type_fps: u32,
    normalizer: Normalizer,
    input: InputStage,
    name: String,
    last_keyframe: Option<Instant>,
}

/// A frame handed to the MFT, until its output comes back.
struct InFlight {
    sample_time: i64,
    timestamp_us: i64,
    submitted: Instant,
    /// Holds the texture so nothing reuses it while the encoder reads it.
    _surface: Surface,
}

struct Pending {
    surface: Surface,
    timestamp_us: i64,
    keyframe: bool,
    submitted: Instant,
}

enum Submitted {
    Accepted(InFlight),
    /// The encoder wasn't ready after all; the frame comes back to be queued again.
    NotAccepting(Pending),
}

pub(crate) fn subtype(codec: Codec) -> GUID {
    match codec {
        Codec::H264 => MFVideoFormat_H264,
        Codec::Hevc => MFVideoFormat_HEVC,
        Codec::Av1 => MFVideoFormat_AV1,
    }
}

fn profile(codec: Codec) -> u32 {
    match codec {
        Codec::H264 => eAVEncH264VProfile_High.0 as u32,
        Codec::Hevc => eAVEncH265VProfile_Main_420_8.0 as u32,
        Codec::Av1 => eAVEncAV1VProfile_Main_420_8.0 as u32,
    }
}

fn pack(hi: u32, lo: u32) -> u64 {
    (u64::from(hi) << 32) | u64::from(lo)
}

/// Hardware encoder MFTs for `codec` on the shared device's GPU, best first.
pub(crate) fn enumerate(gpu: &Gpu, codec: Codec) -> Vec<IMFActivate> {
    let input = MFT_REGISTER_TYPE_INFO {
        guidMajorType: MFMediaType_Video,
        guidSubtype: MFVideoFormat_NV12,
    };
    let output = MFT_REGISTER_TYPE_INFO {
        guidMajorType: MFMediaType_Video,
        guidSubtype: subtype(codec),
    };
    let flags = MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER;
    let mut list: *mut Option<IMFActivate> = std::ptr::null_mut();
    let mut count = 0u32;
    // SAFETY: valid type infos and out-pointers; the returned array is freed below after its
    // elements are moved out.
    unsafe {
        // MFTEnum2 (Windows 10 1703+) with the adapter LUID returns the MFT bound to our GPU on
        // multi-GPU machines; MFTEnumEx lists every vendor's and is filtered by vendor id.
        let mut attrs: Option<IMFAttributes> = None;
        let by_luid = MFCreateAttributes(&mut attrs, 1).is_ok()
            && attrs.as_ref().is_some_and(|a| {
                let luid = gpu.luid;
                let bytes = std::slice::from_raw_parts(
                    &luid as *const _ as *const u8,
                    std::mem::size_of_val(&luid),
                );
                a.SetBlob(&MFT_ENUM_ADAPTER_LUID, bytes).is_ok()
            })
            && MFTEnum2(
                MFT_CATEGORY_VIDEO_ENCODER,
                flags,
                Some(&input),
                Some(&output),
                attrs.as_ref(),
                &mut list,
                &mut count,
            )
            .is_ok();
        // Some older drivers register their MFT without adapter binding: an empty answer by
        // LUID falls back to the vendor-filtered list too.
        let by_luid = by_luid && count > 0;
        if !by_luid {
            if !list.is_null() {
                CoTaskMemFree(Some(list as *const _));
            }
            list = std::ptr::null_mut();
            count = 0;
            if MFTEnumEx(
                MFT_CATEGORY_VIDEO_ENCODER,
                flags,
                Some(&input),
                Some(&output),
                &mut list,
                &mut count,
            )
            .is_err()
            {
                return Vec::new();
            }
        }
        let mut out = Vec::with_capacity(count as usize);
        for i in 0..count as usize {
            if let Some(a) = std::ptr::read(list.add(i)) {
                if by_luid || vendor_matches(&a, gpu.vendor_id) {
                    out.push(a);
                }
            }
        }
        if !list.is_null() {
            CoTaskMemFree(Some(list as *const _));
        }
        out
    }
}

fn vendor_matches(activate: &IMFActivate, vendor: u32) -> bool {
    let Some(id) = attr_string(activate, &MFT_ENUM_HARDWARE_VENDOR_ID_Attribute) else {
        return true; // unknown: let opening it decide
    };
    id.to_ascii_uppercase()
        .contains(&format!("VEN_{vendor:04X}"))
}

fn attr_string(attrs: &IMFAttributes, key: &GUID) -> Option<String> {
    let mut ptr = PWSTR::null();
    let mut len = 0u32;
    // SAFETY: MF allocates the string with CoTaskMemAlloc; it's copied and freed here.
    unsafe {
        attrs.GetAllocatedString(key, &mut ptr, &mut len).ok()?;
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(ptr.0, len as usize));
        CoTaskMemFree(Some(ptr.0 as *const _));
        Some(s)
    }
}

fn variant_u32(value: u32) -> VARIANT {
    let mut v = VARIANT::default();
    // SAFETY: writes the VT_UI4 arm of a zeroed VARIANT (nothing to free).
    unsafe {
        let inner = &mut *v.Anonymous.Anonymous;
        inner.vt = VT_UI4;
        inner.Anonymous.ulVal = value;
    }
    v
}

fn variant_bool(value: bool) -> VARIANT {
    let mut v = VARIANT::default();
    // SAFETY: writes the VT_BOOL arm of a zeroed VARIANT (nothing to free).
    unsafe {
        let inner = &mut *v.Anonymous.Anonymous;
        inner.vt = VT_BOOL;
        inner.Anonymous.boolVal = VARIANT_BOOL(if value { -1 } else { 0 });
    }
    v
}

fn set_u32(api: &ICodecAPI, key: &GUID, value: u32) -> windows::core::Result<()> {
    // SAFETY: valid key and VARIANT.
    unsafe { api.SetValue(key, &variant_u32(value)) }
}

fn set_bool(api: &ICodecAPI, key: &GUID, value: bool) -> windows::core::Result<()> {
    // SAFETY: valid key and VARIANT.
    unsafe { api.SetValue(key, &variant_bool(value)) }
}

/// The encoder's own GOP: an hour, i.e. never in practice. Keyframes come when requested, and
/// the safety keyframe is forced by time (`EncoderConfig::keyframe_interval`), which stays right
/// when the frame rate changes.
fn gop_frames(config: &EncoderConfig) -> u32 {
    config.fps.max(1).saturating_mul(3_600)
}

impl Session {
    fn open(gpu: &Arc<Gpu>, config: &EncoderConfig, pump_tx: Sender<Msg>) -> Result<Self> {
        let candidates = enumerate(gpu, config.codec);
        if candidates.is_empty() {
            return Err(StreamError::NoHardwareEncoder(
                config.codec,
                config.width,
                config.height,
                config.fps,
            ));
        }
        let mut errors = Vec::new();
        for activate in candidates {
            let name = attr_string(&activate, &MFT_FRIENDLY_NAME_Attribute)
                .unwrap_or_else(|| "hardware MFT".into());
            match Self::open_one(gpu, config, &activate, name.clone(), pump_tx.clone()) {
                Ok(session) => return Ok(session),
                Err(e) => {
                    errors.push(format!("{name}: {e}"));
                    // SAFETY: releases the MFT this activation object created, if any.
                    let _ = unsafe { activate.ShutdownObject() };
                }
            }
        }
        Err(StreamError::Platform(format!(
            "no hardware {:?} encoder opened at {}x{}@{}: {}",
            config.codec,
            config.width,
            config.height,
            config.fps,
            errors.join("; ")
        )))
    }

    fn open_one(
        gpu: &Arc<Gpu>,
        config: &EncoderConfig,
        activate: &IMFActivate,
        name: String,
        pump_tx: Sender<Msg>,
    ) -> Result<Self> {
        // SAFETY: standard MFT activation and configuration on objects we own; every pointer
        // argument is a live local.
        unsafe {
            let transform: IMFTransform = activate.ActivateObject().ctx("ActivateObject")?;
            let attrs = transform.GetAttributes().ctx("GetAttributes")?;
            if attrs.GetUINT32(&MF_TRANSFORM_ASYNC).unwrap_or(0) == 0 {
                return Err(StreamError::Platform("not an asynchronous MFT".into()));
            }
            attrs
                .SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)
                .ctx("MF_TRANSFORM_ASYNC_UNLOCK")?;
            let _ = attrs.SetUINT32(&MF_LOW_LATENCY, 1);

            let mut token = 0u32;
            let mut manager = None;
            MFCreateDXGIDeviceManager(&mut token, &mut manager).ctx("MFCreateDXGIDeviceManager")?;
            let manager: IMFDXGIDeviceManager =
                manager.ok_or_else(|| StreamError::Platform("no DXGI device manager".into()))?;
            manager
                .ResetDevice(&gpu.device, token)
                .ctx("IMFDXGIDeviceManager::ResetDevice")?;
            transform
                .ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, manager.as_raw() as usize)
                .ctx("MFT_MESSAGE_SET_D3D_MANAGER")?;

            let codec_api: ICodecAPI = transform.cast().ctx("ICodecAPI")?;
            // Some encoders take the rate control mode and GOP only before the types are set,
            // others only after: set them on both sides. (NVIDIA's MFTs accept a GOP size after
            // the types without error but keep their default, a keyframe every second.)
            let _ = set_u32(
                &codec_api,
                &CODECAPI_AVEncCommonRateControlMode,
                eAVEncCommonRateControlMode_CBR.0 as u32,
            );
            let _ = set_bool(&codec_api, &CODECAPI_AVLowLatencyMode, true);
            let _ = set_u32(&codec_api, &CODECAPI_AVEncMPVDefaultBPictureCount, 0);
            let _ = set_u32(&codec_api, &CODECAPI_AVEncMPVGOPSize, gop_frames(config));

            let output = MFCreateMediaType().ctx("MFCreateMediaType")?;
            output
                .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .ctx("output major type")?;
            output
                .SetGUID(&MF_MT_SUBTYPE, &subtype(config.codec))
                .ctx("output subtype")?;
            output
                .SetUINT32(
                    &MF_MT_AVG_BITRATE,
                    config.bitrate_bps.min(u64::from(u32::MAX)) as u32,
                )
                .ctx("MF_MT_AVG_BITRATE")?;
            set_video_attrs(&output, config)?;
            output
                .SetUINT32(&MF_MT_MPEG2_PROFILE, profile(config.codec))
                .ctx("profile")?;
            transform
                .SetOutputType(0, &output, 0)
                .ctx("SetOutputType")?;

            let input = Self::input_type(&transform, config)?;
            transform
                .SetInputType(0, &input, 0)
                .ctx("SetInputType (NV12)")?;

            let _ = set_u32(
                &codec_api,
                &CODECAPI_AVEncCommonRateControlMode,
                eAVEncCommonRateControlMode_CBR.0 as u32,
            );
            let _ = set_bool(&codec_api, &CODECAPI_AVLowLatencyMode, true);
            let _ = set_u32(&codec_api, &CODECAPI_AVEncMPVDefaultBPictureCount, 0);
            let _ = set_u32(&codec_api, &CODECAPI_AVEncMPVGOPSize, gop_frames(config));
            set_u32(
                &codec_api,
                &CODECAPI_AVEncCommonMeanBitRate,
                config.bitrate_bps.min(u64::from(u32::MAX)) as u32,
            )
            .ctx("CODECAPI_AVEncCommonMeanBitRate")?;

            let info = transform
                .GetOutputStreamInfo(0)
                .ctx("GetOutputStreamInfo")?;
            let provides_samples = info.dwFlags
                & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES.0)
                    as u32
                != 0;

            let mut normalizer = Normalizer::new(config.codec);
            if let Ok(current) = transform.GetOutputCurrentType(0) {
                if let Some(header) = blob(&current, &MF_MT_MPEG_SEQUENCE_HEADER) {
                    normalizer.seed(&header);
                }
            }

            transform
                .ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0)
                .ctx("MFT_MESSAGE_COMMAND_FLUSH")?;
            transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)
                .ctx("MFT_MESSAGE_NOTIFY_BEGIN_STREAMING")?;
            transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)
                .ctx("MFT_MESSAGE_NOTIFY_START_OF_STREAM")?;

            let generator: IMFMediaEventGenerator =
                transform.cast().ctx("IMFMediaEventGenerator")?;
            let pump: IMFAsyncCallback = EventPump {
                generator: generator.clone(),
                tx: pump_tx,
            }
            .into();
            generator.BeginGetEvent(&pump, None).ctx("BeginGetEvent")?;

            Ok(Self {
                activate: activate.clone(),
                transform,
                codec_api,
                generator,
                pump,
                manager,
                input_type: input,
                copy_input: None,
                gpu: gpu.clone(),
                provides_samples,
                output_buffer_size: info.cbSize,
                config: config.clone(),
                type_fps: config.fps,
                normalizer,
                input: InputStage::new(gpu, (config.width, config.height), config.fps),
                name,
                last_keyframe: None,
            })
        }
    }

    /// The MFT's own NV12 input type (it may carry private attributes), sized to the session.
    fn input_type(transform: &IMFTransform, config: &EncoderConfig) -> Result<IMFMediaType> {
        // SAFETY: plain MF type negotiation on a live transform.
        unsafe {
            let mut index = 0;
            while let Ok(t) = transform.GetInputAvailableType(0, index) {
                if t.GetGUID(&MF_MT_SUBTYPE).ok() == Some(MFVideoFormat_NV12) {
                    set_video_attrs(&t, config)?;
                    return Ok(t);
                }
                index += 1;
            }
            let t = MFCreateMediaType().ctx("MFCreateMediaType")?;
            t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .ctx("input major type")?;
            t.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)
                .ctx("input subtype")?;
            set_video_attrs(&t, config)?;
            Ok(t)
        }
    }

    fn run(mut self, rx: Receiver<Msg>, mut sink: EncodedSink, shared: &Shared) {
        let mut need_input = 0u32;
        let mut queue: VecDeque<Pending> = VecDeque::new();
        let mut in_flight: VecDeque<InFlight> = VecDeque::new();
        let mut last_sample_time = i64::MIN;
        let mut consecutive_failures = 0u32;
        let fail = |msg: String| {
            *shared.failed.lock().unwrap_or_else(PoisonError::into_inner) = Some(msg);
        };

        while let Ok(msg) = rx.recv() {
            match msg {
                Msg::Frame {
                    surface,
                    timestamp_us,
                    keyframe,
                    submitted,
                } => {
                    queue.push_back(Pending {
                        surface,
                        timestamp_us,
                        keyframe,
                        submitted,
                    });
                    while queue.len() > QUEUE_MAX {
                        let dropped = queue.pop_front().expect("non-empty");
                        // A keyframe request must survive its frame being dropped.
                        if dropped.keyframe {
                            if let Some(next) = queue.front_mut() {
                                next.keyframe = true;
                            }
                        }
                        shared
                            .stats
                            .lock()
                            .unwrap_or_else(PoisonError::into_inner)
                            .dropped(1);
                    }
                }
                Msg::Event { kind, status } => {
                    if status.is_err() {
                        fail(format!("{}: encoder error {status:?}", self.name));
                        break;
                    }
                    if kind == METransformNeedInput.0 {
                        need_input += 1;
                    } else if kind == METransformHaveOutput.0 {
                        if let Err(e) = self.take_output(&mut in_flight, &mut sink, shared) {
                            fail(format!("{}: {e}", self.name));
                            break;
                        }
                    } else if kind == MEError.0 {
                        fail(format!("{}: encoder error", self.name));
                        break;
                    }
                    // SAFETY: re-arms the single outstanding event request.
                    if let Err(e) = unsafe { self.generator.BeginGetEvent(&self.pump, None) } {
                        fail(format!("{}: BeginGetEvent: {e}", self.name));
                        break;
                    }
                }
                Msg::PumpFailed(hr) => {
                    if hr != MF_E_SHUTDOWN {
                        fail(format!("{}: event queue failed {hr:?}", self.name));
                    }
                    break;
                }
                Msg::Rate { bitrate, fps } => self.set_rate(bitrate, fps),
                Msg::Stop => break,
            }
            // Feed whatever the encoder has asked for.
            while need_input > 0 {
                let Some(pending) = queue.pop_front() else {
                    break;
                };
                match self.submit(pending, &mut last_sample_time) {
                    Ok(Submitted::Accepted(f)) => {
                        need_input -= 1;
                        consecutive_failures = 0;
                        in_flight.push_back(f);
                    }
                    Ok(Submitted::NotAccepting(p)) => {
                        // Our count of input requests ran ahead of the encoder's: resync and
                        // wait for its next request with the frame back at the front.
                        need_input = 0;
                        queue.push_front(p);
                    }
                    Err(e) => {
                        shared
                            .stats
                            .lock()
                            .unwrap_or_else(PoisonError::into_inner)
                            .dropped(1);
                        consecutive_failures += 1;
                        // A lost device, or a session that fails every frame, is reported to
                        // the caller (which can open another) instead of going dark.
                        if !self.gpu.alive() || consecutive_failures >= MAX_CONSECUTIVE_FAILURES {
                            fail(format!("{}: {e}", self.name));
                            return;
                        }
                    }
                }
            }
        }
    }

    fn submit(&mut self, p: Pending, last_sample_time: &mut i64) -> Result<Submitted> {
        let input = self.input.prepare(&p.surface)?;
        // Sample times must increase; capture times do, but a caller may re-encode a frame.
        let sample_time =
            (p.timestamp_us.saturating_mul(10)).max(last_sample_time.saturating_add(1));
        *last_sample_time = sample_time;
        let duration = 10_000_000 / i64::from(self.config.fps.max(1));

        // The first frame is a keyframe anyway; after that, on request or when the safety
        // interval has passed.
        let interval = self.config.keyframe_interval;
        let safety_due = self
            .last_keyframe
            .is_some_and(|t| !interval.is_zero() && t.elapsed() >= interval);
        if (p.keyframe || safety_due) && self.last_keyframe.is_some() {
            let _ = set_u32(&self.codec_api, &CODECAPI_AVEncVideoForceKeyFrame, 1);
            // Counted from the request, so a slow keyframe isn't asked for twice.
            self.last_keyframe = Some(Instant::now());
        }

        let sample = match &self.copy_input {
            Some(copy) => copy.fill(&self.gpu, input.texture())?,
            None => wrap_texture(input.texture())?,
        };
        stamp(&sample, sample_time, duration)?;
        // SAFETY: hands the sample (which holds its own references) to the MFT, which asked for
        // input.
        match unsafe { self.transform.ProcessInput(0, &sample, 0) } {
            Ok(()) => {}
            Err(e) if e.code() == MF_E_NOTACCEPTING => return Ok(Submitted::NotAccepting(p)),
            Err(e) if self.copy_input.is_none() => {
                // The encoder won't read our texture as it is (bind flags, format details):
                // from now on, copy each frame (GPU to GPU) into samples from its own allocator.
                let copy = CopyInput::new(&self.transform, &self.manager, &self.input_type)
                    .map_err(|c| StreamError::Platform(format!("ProcessInput: {e}; {c}")))?;
                let sample = copy.fill(&self.gpu, input.texture())?;
                stamp(&sample, sample_time, duration)?;
                // SAFETY: as above.
                unsafe { self.transform.ProcessInput(0, &sample, 0) }
                    .ctx("ProcessInput (copied input)")?;
                self.copy_input = Some(copy);
            }
            Err(e) => return Err(StreamError::Platform(format!("ProcessInput: {e}"))),
        }
        Ok(Submitted::Accepted(InFlight {
            sample_time,
            timestamp_us: p.timestamp_us,
            submitted: p.submitted,
            _surface: input,
        }))
    }

    fn take_output(
        &mut self,
        in_flight: &mut VecDeque<InFlight>,
        sink: &mut EncodedSink,
        shared: &Shared,
    ) -> Result<()> {
        // SAFETY: ProcessOutput with one output buffer; the sample and event collection it may
        // return are taken out of the ManuallyDrop fields exactly once so they're released.
        let (result, sample) = unsafe {
            let provided = if self.provides_samples {
                None
            } else {
                Some(self.allocate_sample()?)
            };
            let mut buffer = MFT_OUTPUT_DATA_BUFFER {
                dwStreamID: 0,
                pSample: ManuallyDrop::new(provided),
                dwStatus: 0,
                pEvents: ManuallyDrop::new(None),
            };
            let mut status = 0u32;
            let result =
                self.transform
                    .ProcessOutput(0, std::slice::from_mut(&mut buffer), &mut status);
            drop(ManuallyDrop::into_inner(buffer.pEvents));
            (result, ManuallyDrop::into_inner(buffer.pSample))
        };
        match result {
            Ok(()) => {}
            Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(()),
            Err(e) if e.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                // The encoder changed its output type (e.g. filled in the sequence header).
                // SAFETY: type renegotiation on the live transform.
                unsafe {
                    let t = self
                        .transform
                        .GetOutputAvailableType(0, 0)
                        .ctx("GetOutputAvailableType")?;
                    self.transform
                        .SetOutputType(0, &t, 0)
                        .ctx("SetOutputType")?;
                    if let Some(header) = blob(&t, &MF_MT_MPEG_SEQUENCE_HEADER) {
                        self.normalizer.seed(&header);
                    }
                }
                return Ok(());
            }
            Err(e) => return Err(StreamError::Platform(format!("ProcessOutput: {e}"))),
        }
        let Some(sample) = sample else { return Ok(()) };
        let (time, clean, data) = read_sample(&sample)?;

        // Without B-frames outputs follow inputs in order. Inputs ahead of the one this output
        // carries the time of never produced output: the encoder dropped them. An encoder that
        // rewrites times matches nothing; then the oldest input is the one that came out.
        let matched = match in_flight.iter().position(|f| f.sample_time == time) {
            Some(skipped) => {
                in_flight.drain(..skipped);
                if skipped > 0 {
                    shared
                        .stats
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .dropped(skipped as u64);
                }
                in_flight.pop_front()
            }
            None => in_flight.pop_front(),
        };
        let now = Instant::now();
        let (timestamp_us, encode_us) = match &matched {
            Some(f) => (
                f.timestamp_us,
                now.duration_since(f.submitted)
                    .as_micros()
                    .min(u128::from(u32::MAX)) as u32,
            ),
            None => (time / 10, 0),
        };
        let au = self.normalizer.process(&data, clean);
        if au.keyframe {
            self.last_keyframe = Some(now);
        }
        shared
            .stats
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .frame_out(now, encode_us, au.keyframe);
        sink(EncodedFrame {
            codec: self.config.codec,
            data: au.data,
            keyframe: au.keyframe,
            width: self.config.width,
            height: self.config.height,
            timestamp_us,
            encode_us,
        });
        Ok(())
    }

    /// For MFTs that want the caller to supply output samples (hardware ones normally don't).
    fn allocate_sample(&self) -> Result<IMFSample> {
        let size = self
            .output_buffer_size
            .max(self.config.width * self.config.height * 3 / 2);
        // SAFETY: plain MF allocations.
        unsafe {
            let buffer = MFCreateMemoryBuffer(size).ctx("MFCreateMemoryBuffer")?;
            let sample = MFCreateSample().ctx("MFCreateSample")?;
            sample.AddBuffer(&buffer).ctx("AddBuffer")?;
            Ok(sample)
        }
    }

    fn set_rate(&mut self, bitrate: u64, fps: u32) {
        // Rate control budgets bitrate / type_fps per frame. When frames arrive at a lower rate
        // (detail mode, a still screen) scale the target so each still gets bitrate / fps.
        let effective = (u128::from(bitrate) * u128::from(self.type_fps) / u128::from(fps.max(1)))
            .min(u128::from(u32::MAX)) as u32;
        let _ = set_u32(&self.codec_api, &CODECAPI_AVEncCommonMeanBitRate, effective);
        self.config.bitrate_bps = bitrate;
        self.config.fps = fps;
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        // SAFETY: asynchronous MFTs must be shut down explicitly; this also completes the
        // outstanding BeginGetEvent (with MF_E_SHUTDOWN), releasing the pump and its references.
        unsafe {
            if let Ok(shutdown) = self.transform.cast::<IMFShutdown>() {
                let _ = shutdown.Shutdown();
            }
            let _ = self.activate.ShutdownObject();
        }
    }
}

/// An MF sample around our own texture: no copy.
fn wrap_texture(texture: &ID3D11Texture2D) -> Result<IMFSample> {
    // SAFETY: the buffer and sample each hold a reference to the texture; nothing is borrowed.
    unsafe {
        let buffer = MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, texture, 0, false)
            .ctx("MFCreateDXGISurfaceBuffer")?;
        if let Ok(b2) = buffer.cast::<IMF2DBuffer>() {
            if let Ok(len) = b2.GetContiguousLength() {
                let _ = buffer.SetCurrentLength(len);
            }
        }
        let sample = MFCreateSample().ctx("MFCreateSample")?;
        sample.AddBuffer(&buffer).ctx("AddBuffer")?;
        Ok(sample)
    }
}

fn stamp(sample: &IMFSample, time: i64, duration: i64) -> Result<()> {
    // SAFETY: plain setters on a sample we own.
    unsafe {
        sample.SetSampleTime(time).ctx("SetSampleTime")?;
        let _ = sample.SetSampleDuration(duration);
    }
    Ok(())
}

/// The fallback input path: samples from the MFT's own allocator (textures made the way it
/// wants them, on the shared device), filled with a GPU copy of each frame.
struct CopyInput {
    allocator: IMFVideoSampleAllocatorEx,
}

impl CopyInput {
    fn new(
        transform: &IMFTransform,
        manager: &IMFDXGIDeviceManager,
        input_type: &IMFMediaType,
    ) -> Result<Self> {
        // SAFETY: standard allocator creation; the raw pointer is adopted by the smart pointer
        // exactly once.
        unsafe {
            let mut raw = std::ptr::null_mut();
            MFCreateVideoSampleAllocatorEx(&IMFVideoSampleAllocatorEx::IID, &mut raw)
                .ctx("MFCreateVideoSampleAllocatorEx")?;
            let allocator = IMFVideoSampleAllocatorEx::from_raw(raw);
            allocator
                .SetDirectXManager(manager)
                .ctx("IMFVideoSampleAllocatorEx::SetDirectXManager")?;
            // The input stream's attributes carry the texture bind flags and usage the encoder
            // wants (MF_SA_D3D11_BINDFLAGS / MF_SA_D3D11_USAGE), where it states them.
            let wanted = transform.GetInputStreamAttributes(0).ok();
            allocator
                .InitializeSampleAllocatorEx(2, 8, wanted.as_ref(), input_type)
                .ctx("InitializeSampleAllocatorEx")?;
            Ok(Self { allocator })
        }
    }

    fn fill(&self, gpu: &Gpu, src: &ID3D11Texture2D) -> Result<IMFSample> {
        // SAFETY: the allocator's sample holds a DXGI buffer on the shared device; its texture
        // is adopted once from GetResource and written only by the copy, before the sample goes
        // to the MFT. Source and destination are both NV12 at the session size.
        unsafe {
            let sample = self
                .allocator
                .AllocateSample()
                .ctx("AllocateSample (all samples in use)")?;
            let buffer = sample.GetBufferByIndex(0).ctx("GetBufferByIndex")?;
            let dxgi: IMFDXGIBuffer = buffer.cast().ctx("IMFDXGIBuffer")?;
            let mut raw = std::ptr::null_mut();
            dxgi.GetResource(&ID3D11Texture2D::IID, &mut raw)
                .ctx("IMFDXGIBuffer::GetResource")?;
            let dst = ID3D11Texture2D::from_raw(raw);
            let subresource = dxgi.GetSubresourceIndex().ctx("GetSubresourceIndex")?;
            gpu.context
                .CopySubresourceRegion(&dst, subresource, 0, 0, 0, src, 0, None);
            gpu.context.Flush();
            Ok(sample)
        }
    }
}

fn set_video_attrs(t: &IMFMediaType, config: &EncoderConfig) -> Result<()> {
    // SAFETY: plain attribute setters on a media type we own.
    unsafe {
        t.SetUINT64(&MF_MT_FRAME_SIZE, pack(config.width, config.height))
            .ctx("MF_MT_FRAME_SIZE")?;
        t.SetUINT64(&MF_MT_FRAME_RATE, pack(config.fps, 1))
            .ctx("MF_MT_FRAME_RATE")?;
        t.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1))
            .ctx("MF_MT_PIXEL_ASPECT_RATIO")?;
        t.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)
            .ctx("MF_MT_INTERLACE_MODE")?;
        // What the video processor produced: BT.709, limited range. Signalled in the VUI.
        let _ = t.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32);
        let _ = t.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32);
        let _ = t.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32);
        let _ = t.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32);
    }
    Ok(())
}

fn blob(attrs: &IMFAttributes, key: &GUID) -> Option<Vec<u8>> {
    // SAFETY: the buffer is sized from GetBlobSize and filled by GetBlob.
    unsafe {
        let size = attrs.GetBlobSize(key).ok()?;
        let mut buf = vec![0u8; size as usize];
        attrs.GetBlob(key, &mut buf, None).ok()?;
        Some(buf)
    }
}

/// (sample time, clean point, bytes) of an encoded sample.
fn read_sample(sample: &IMFSample) -> Result<(i64, bool, Vec<u8>)> {
    // SAFETY: the buffer is locked, copied out and unlocked; the pointer isn't kept.
    unsafe {
        let time = sample.GetSampleTime().unwrap_or(0);
        let clean = sample.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) != 0;
        let buffer = sample
            .ConvertToContiguousBuffer()
            .ctx("ConvertToContiguousBuffer")?;
        let mut ptr = std::ptr::null_mut();
        let mut len = 0u32;
        buffer
            .Lock(&mut ptr, None, Some(&mut len))
            .ctx("IMFMediaBuffer::Lock")?;
        let data = std::slice::from_raw_parts(ptr, len as usize).to_vec();
        let _ = buffer.Unlock();
        Ok((time, clean, data))
    }
}
