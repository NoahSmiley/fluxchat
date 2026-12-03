//! NVENC driven directly through the NVIDIA Video Codec SDK API (12.0), loaded at run time from
//! the driver's `nvEncodeAPI64.dll`, on the shared D3D11 device: ultra-low-latency tuning, CBR
//! with a short VBV, no B-frames, infinite GOP with IDR on demand (plus a time-based safety
//! keyframe), optional intra refresh, live bitrate and frame-rate changes through
//! `nvEncReconfigureEncoder`. Needs driver 522.25 or later (API 12.0); AV1 needs an RTX 40-series
//! (Ada) or newer GPU.
//!
//! Synchronous mode: the session thread submits a frame and waits for its bitstream (a few
//! milliseconds), so each frame comes out the moment it's done; frames arriving meanwhile queue,
//! and the oldest are dropped (and counted) if more than a few wait.

mod sys;

use std::collections::{HashMap, VecDeque};
use std::ffi::{c_void, CStr};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use windows::core::{Interface, GUID};
// `RECT` is named by the generated bindings (`use super::{GUID, RECT}`).
use windows::Win32::Foundation::{HMODULE, RECT};
use windows::Win32::Graphics::Direct3D11::ID3D11Texture2D;
use windows::Win32::System::LibraryLoader::{
    GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
};

use self::sys::*;
use super::bitstream::Normalizer;
use super::device::Gpu;
use super::input::InputStage;
use super::preset::{preset, Preset};
use super::stats::StatsWindow;
use super::texture::Surface;
use super::thread::{Com, Mmcss};
use super::EncoderOptions;
use crate::{
    Codec, ContentMode, EncodedFrame, EncodedSink, Encoder, EncoderConfig, EncoderStats, Frame,
    Result, StreamError,
};

// The header's GUIDs (bindgen can't translate `static const GUID`), copied from nvEncodeAPI.h
// 12.0.
const CODEC_H264: GUID = GUID::from_values(
    0x6bc82762,
    0x4e63,
    0x4ca4,
    [0xaa, 0x85, 0x1e, 0x50, 0xf3, 0x21, 0xf6, 0xbf],
);
const CODEC_HEVC: GUID = GUID::from_values(
    0x790cdc88,
    0x4522,
    0x4d7b,
    [0x94, 0x25, 0xbd, 0xa9, 0x97, 0x5f, 0x76, 0x03],
);
const CODEC_AV1: GUID = GUID::from_values(
    0x0a352289,
    0x0aa7,
    0x4759,
    [0x86, 0x2d, 0x5d, 0x15, 0xcd, 0x16, 0xd2, 0x54],
);
const H264_PROFILE_HIGH: GUID = GUID::from_values(
    0xe7cbc309,
    0x4f7a,
    0x4b89,
    [0xaf, 0x2a, 0xd5, 0x37, 0xc9, 0x2b, 0xe3, 0x10],
);
const HEVC_PROFILE_MAIN: GUID = GUID::from_values(
    0xb514c39a,
    0xb55b,
    0x40fa,
    [0x87, 0x8f, 0xf1, 0x25, 0x3b, 0x4d, 0xfd, 0xec],
);
const AV1_PROFILE_MAIN: GUID = GUID::from_values(
    0x5f2a39f5,
    0xf14e,
    0x4f95,
    [0x9a, 0x9e, 0xb7, 0x6d, 0x56, 0x8f, 0xcf, 0x97],
);
/// P2: faster still, for HEVC motion at sizes and rates P3 cannot keep up with.
const PRESET_P2: GUID = GUID::from_values(
    0xf581cfb8,
    0x88d6,
    0x4381,
    [0x93, 0xf0, 0xdf, 0x13, 0xf9, 0xc2, 0x7d, 0xab],
);
/// P3: faster, for motion (games, video) at high frame rates.
const PRESET_P3: GUID = GUID::from_values(
    0x36850110,
    0x3a07,
    0x441f,
    [0x94, 0xd5, 0x36, 0x70, 0x63, 0x1f, 0x91, 0xf6],
);
/// P5: slower, better per-frame quality, for detail (text, code).
const PRESET_P5: GUID = GUID::from_values(
    0x21c6e6b4,
    0x297a,
    0x4cba,
    [0x99, 0x8f, 0xb6, 0xcb, 0xde, 0x72, 0xad, 0xe3],
);

// The header's struct version macros: NVENCAPI_STRUCT_VERSION(v) = API version | v << 16 | 7 << 28.
const fn struct_version(v: u32) -> u32 {
    NVENCAPI_VERSION | (v << 16) | (0x7 << 28)
}
const FUNCTION_LIST_VER: u32 = struct_version(2);
const OPEN_SESSION_VER: u32 = struct_version(1);
const CAPS_PARAM_VER: u32 = struct_version(1);
const PRESET_CONFIG_VER: u32 = struct_version(4) | (1 << 31);
const CONFIG_VER: u32 = struct_version(8) | (1 << 31);
const INITIALIZE_PARAMS_VER: u32 = struct_version(5) | (1 << 31);
const RECONFIGURE_PARAMS_VER: u32 = struct_version(1) | (1 << 31);
const CREATE_BITSTREAM_BUFFER_VER: u32 = struct_version(1);
const REGISTER_RESOURCE_VER: u32 = struct_version(4);
const MAP_INPUT_RESOURCE_VER: u32 = struct_version(4);
const PIC_PARAMS_VER: u32 = struct_version(6) | (1 << 31);
const LOCK_BITSTREAM_VER: u32 = struct_version(2);
const SEQUENCE_PARAM_PAYLOAD_VER: u32 = struct_version(1);
/// What `NvEncodeAPIGetMaxSupportedVersion` reports for 12.0: major << 4 | minor.
const NEEDED_DRIVER_API: u32 = (NVENCAPI_MAJOR_VERSION << 4) | NVENCAPI_MINOR_VERSION;

#[cfg(target_pointer_width = "64")]
const DLL: windows::core::PCWSTR = windows::core::w!("nvEncodeAPI64.dll");
#[cfg(not(target_pointer_width = "64"))]
const DLL: windows::core::PCWSTR = windows::core::w!("nvEncodeAPI.dll");

/// Frames waiting while one encodes; beyond this the oldest are dropped (and counted).
const QUEUE_MAX: usize = 2;
/// Frames in a row the session may fail before `encode` reports it broken (about half a second
/// at 60 fps), so the caller can open another session rather than stream nothing.
const MAX_CONSECUTIVE_FAILURES: u32 = 30;
/// Registered input textures (capture pools reuse a handful); the cache resets past this.
const MAX_REGISTERED: usize = 16;

/// The driver's function table, and the entry point that made it.
struct Api(NV_ENCODE_API_FUNCTION_LIST, CreateInstanceFn);

// SAFETY: a table of function pointers into the driver DLL, filled once and never mutated, and
// the DLL's own entry point; the DLL is never unloaded. The raw pointers in it are reserved fields that are never read.
unsafe impl Send for Api {}
// SAFETY: as above.
unsafe impl Sync for Api {}

type GetMaxVersionFn = unsafe extern "system" fn(*mut u32) -> NVENCSTATUS;
type CreateInstanceFn = unsafe extern "system" fn(*mut NV_ENCODE_API_FUNCTION_LIST) -> NVENCSTATUS;

fn api() -> Result<&'static Api> {
    static API: OnceLock<std::result::Result<Api, String>> = OnceLock::new();
    API.get_or_init(load)
        .as_ref()
        .map_err(|e| StreamError::Platform(e.clone()))
}

fn load() -> std::result::Result<Api, String> {
    // SAFETY: loads the driver's DLL from System32 only (never the app directory); the module
    // stays loaded for the life of the process. The exports are cast to their documented
    // signatures from nvEncodeAPI.h.
    unsafe {
        let module: HMODULE = LoadLibraryExW(DLL, None, LOAD_LIBRARY_SEARCH_SYSTEM32)
            .map_err(|_| "nvEncodeAPI64.dll not found (no NVIDIA driver)".to_owned())?;
        let max = GetProcAddress(
            module,
            windows::core::s!("NvEncodeAPIGetMaxSupportedVersion"),
        )
        .ok_or("NvEncodeAPIGetMaxSupportedVersion missing")?;
        let create = GetProcAddress(module, windows::core::s!("NvEncodeAPICreateInstance"))
            .ok_or("NvEncodeAPICreateInstance missing")?;
        let max: GetMaxVersionFn = std::mem::transmute(max);
        let create: CreateInstanceFn = std::mem::transmute(create);
        let mut version = 0u32;
        if max(&mut version) != NV_ENC_SUCCESS {
            return Err("NvEncodeAPIGetMaxSupportedVersion failed".into());
        }
        if version < NEEDED_DRIVER_API {
            return Err(format!(
                "the NVIDIA driver supports NVENC API {}.{}; 12.0 needs driver 522.25 or later",
                version >> 4,
                version & 0xf
            ));
        }
        let mut list = NV_ENCODE_API_FUNCTION_LIST {
            version: FUNCTION_LIST_VER,
            ..Default::default()
        };
        let status = create(&mut list);
        if status != NV_ENC_SUCCESS {
            return Err(format!("NvEncodeAPICreateInstance failed ({status})"));
        }
        Ok(Api(list, create))
    }
}

fn codec_guid(codec: Codec) -> GUID {
    match codec {
        Codec::H264 => CODEC_H264,
        Codec::Hevc => CODEC_HEVC,
        Codec::Av1 => CODEC_AV1,
    }
}

/// (adapter LUID low, high, codec) -> whether NVENC encodes it.
type Availability = HashMap<(u32, i32, Codec), bool>;

/// Whether NVENC can encode `codec` on the shared device (cached per GPU and codec).
pub(crate) fn available(gpu: &Gpu, codec: Codec) -> bool {
    static CACHE: Mutex<Option<Availability>> = Mutex::new(None);
    let key = (gpu.luid.LowPart, gpu.luid.HighPart, codec);
    if let Some(&known) = CACHE
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get_or_insert_with(HashMap::new)
        .get(&key)
    {
        return known;
    }
    let ok = RawSession::open(gpu).is_ok_and(|s| s.supports(codec));
    CACHE
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get_or_insert_with(HashMap::new)
        .insert(key, ok);
    ok
}

/// An open NVENC session handle, destroyed on drop.
struct RawSession {
    api: &'static Api,
    encoder: *mut c_void,
}

macro_rules! call {
    ($api:expr, $f:ident) => {
        $api.0.$f.ok_or_else(|| {
            StreamError::Platform(concat!(stringify!($f), " missing from the driver").into())
        })?
    };
}

impl RawSession {
    fn open(gpu: &Gpu) -> Result<Self> {
        let api = api()?;
        // Declare our API version to the driver again before every session. Once one of
        // NVIDIA's Media Foundation encoder MFTs has been opened in this process (the H.264 MFT
        // tried as the fallback, for instance), nvEncOpenEncodeSessionEx fails with
        // NV_ENC_ERR_INVALID_VERSION until NvEncodeAPICreateInstance is called again.
        let mut fresh = NV_ENCODE_API_FUNCTION_LIST {
            version: FUNCTION_LIST_VER,
            ..Default::default()
        };
        // SAFETY: a versioned, zeroed function list for the driver to fill; the table we call
        // through stays the one filled at load (the same driver entry points).
        let status = unsafe { (api.1)(&mut fresh) };
        if status != NV_ENC_SUCCESS {
            return Err(StreamError::Platform(format!(
                "NvEncodeAPICreateInstance failed ({status})"
            )));
        }
        let mut params = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS {
            version: OPEN_SESSION_VER,
            deviceType: NV_ENC_DEVICE_TYPE_DIRECTX,
            device: gpu.device.as_raw(),
            apiVersion: NVENCAPI_VERSION,
            ..Default::default()
        };
        let mut encoder = std::ptr::null_mut();
        let open = call!(api, nvEncOpenEncodeSessionEx);
        // SAFETY: valid params with the right version; the D3D11 device outlives the session
        // (the session holds an `Arc<Gpu>` through its owner).
        let status = unsafe { open(&mut params, &mut encoder) };
        if status != NV_ENC_SUCCESS || encoder.is_null() {
            return Err(StreamError::Platform(format!(
                "nvEncOpenEncodeSessionEx failed ({status})"
            )));
        }
        Ok(Self { api, encoder })
    }

    fn check(&self, status: NVENCSTATUS, what: &str) -> Result<()> {
        if status == NV_ENC_SUCCESS {
            return Ok(());
        }
        let detail = self
            .api
            .0
            .nvEncGetLastErrorString
            // SAFETY: returns a NUL-terminated string owned by the session (or null).
            .map(|f| unsafe { f(self.encoder) })
            .filter(|p| !p.is_null())
            // SAFETY: non-null, NUL-terminated, valid until the next call on this session.
            .map(|p| unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned())
            .unwrap_or_default();
        Err(StreamError::Platform(format!(
            "{what} failed ({status}) {detail}"
        )))
    }

    fn supports(&self, codec: Codec) -> bool {
        self.codec_guids()
            .is_ok_and(|g| g.contains(&codec_guid(codec)))
    }

    fn codec_guids(&self) -> Result<Vec<GUID>> {
        let count_fn = call!(self.api, nvEncGetEncodeGUIDCount);
        let list_fn = call!(self.api, nvEncGetEncodeGUIDs);
        let mut count = 0u32;
        // SAFETY: valid session and out-pointer.
        self.check(
            unsafe { count_fn(self.encoder, &mut count) },
            "nvEncGetEncodeGUIDCount",
        )?;
        let mut guids = vec![GUID::zeroed(); count as usize];
        let mut got = 0u32;
        // SAFETY: the array holds `count` GUIDs.
        self.check(
            unsafe { list_fn(self.encoder, guids.as_mut_ptr(), count, &mut got) },
            "nvEncGetEncodeGUIDs",
        )?;
        guids.truncate(got as usize);
        Ok(guids)
    }

    fn cap(&self, codec: Codec, cap: NV_ENC_CAPS) -> Result<i32> {
        let f = call!(self.api, nvEncGetEncodeCaps);
        let mut param = NV_ENC_CAPS_PARAM {
            version: CAPS_PARAM_VER,
            capsToQuery: cap,
            ..Default::default()
        };
        let mut value = 0;
        // SAFETY: valid session, params and out-pointer.
        self.check(
            unsafe { f(self.encoder, codec_guid(codec), &mut param, &mut value) },
            "nvEncGetEncodeCaps",
        )?;
        Ok(value)
    }
}

impl Drop for RawSession {
    fn drop(&mut self) {
        if let Some(destroy) = self.api.0.nvEncDestroyEncoder {
            // SAFETY: the session is open and destroyed exactly once.
            unsafe { destroy(self.encoder) };
        }
    }
}

pub(crate) struct NvencEncoder {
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
    Rate {
        bitrate: u64,
        fps: u32,
    },
    Stop,
}

impl NvencEncoder {
    pub(crate) fn new(
        gpu: &Arc<Gpu>,
        config: &EncoderConfig,
        options: &EncoderOptions,
        out: EncodedSink,
    ) -> Result<Self> {
        let (tx, rx) = mpsc::channel::<Msg>();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<()>>();
        let shared = Arc::new(Shared::default());
        let name = format!("NVIDIA NVENC {}", codec_name(config.codec));
        let (gpu, config, intra_refresh, thread_shared) = (
            gpu.clone(),
            config.clone(),
            options.intra_refresh,
            shared.clone(),
        );
        let thread = std::thread::Builder::new()
            .name("flux-encode-nvenc".into())
            .spawn(move || {
                let _com = Com::init();
                let _mmcss = Mmcss::join("Capture");
                match Session::open(&gpu, &config, intra_refresh) {
                    Ok(session) => {
                        let _ = ready_tx.send(Ok(()));
                        session.run(rx, out, &thread_shared);
                    }
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                    }
                }
            })
            .map_err(|e| StreamError::Platform(format!("encoder thread: {e}")))?;
        match ready_rx.recv() {
            Ok(Ok(())) => Ok(Self {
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

pub(crate) fn codec_name(codec: Codec) -> &'static str {
    match codec {
        Codec::H264 => "H.264",
        Codec::Hevc => "HEVC",
        Codec::Av1 => "AV1",
    }
}

impl Encoder for NvencEncoder {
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

impl Drop for NvencEncoder {
    fn drop(&mut self) {
        let _ = self.tx.send(Msg::Stop);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

struct Pending {
    surface: Surface,
    timestamp_us: i64,
    keyframe: bool,
    submitted: Instant,
}

struct Registered {
    /// Kept so the pointer stays valid (and unique) while registered.
    texture: ID3D11Texture2D,
    handle: NV_ENC_REGISTERED_PTR,
}

struct Session {
    raw: RawSession,
    gpu: Arc<Gpu>,
    codec: Codec,
    width: u32,
    height: u32,
    keyframe_interval: Duration,
    mode: ContentMode,
    /// Boxed: `init.encodeConfig` points at it.
    config: Box<NV_ENC_CONFIG>,
    init: NV_ENC_INITIALIZE_PARAMS,
    bitstream: NV_ENC_OUTPUT_PTR,
    registered: Vec<Registered>,
    input: InputStage,
    normalizer: Normalizer,
    frame_index: u32,
    last_keyframe: Option<Instant>,
}

impl Session {
    fn open(gpu: &Arc<Gpu>, cfg: &EncoderConfig, intra_refresh: bool) -> Result<Self> {
        let raw = RawSession::open(gpu)?;
        let codec = cfg.codec;
        if !raw.supports(codec) {
            return Err(StreamError::NoHardwareEncoder(
                codec, cfg.width, cfg.height, cfg.fps,
            ));
        }
        let max_w = raw.cap(codec, NV_ENC_CAPS_WIDTH_MAX).unwrap_or(4096);
        let max_h = raw.cap(codec, NV_ENC_CAPS_HEIGHT_MAX).unwrap_or(4096);
        if cfg.width as i32 > max_w || cfg.height as i32 > max_h {
            return Err(StreamError::NoHardwareEncoder(
                codec, cfg.width, cfg.height, cfg.fps,
            ));
        }
        let intra_refresh = intra_refresh
            && raw
                .cap(codec, NV_ENC_CAPS_SUPPORT_INTRA_REFRESH)
                .unwrap_or(0)
                != 0;

        let preset = match preset(codec, cfg.mode, cfg.width, cfg.height, cfg.fps) {
            Preset::P2 => PRESET_P2,
            Preset::P3 => PRESET_P3,
            Preset::P5 => PRESET_P5,
        };
        let mut preset_config = NV_ENC_PRESET_CONFIG {
            version: PRESET_CONFIG_VER,
            presetCfg: NV_ENC_CONFIG {
                version: CONFIG_VER,
                ..Default::default()
            },
            ..Default::default()
        };
        let get_preset = call!(raw.api, nvEncGetEncodePresetConfigEx);
        // SAFETY: valid session, GUIDs and versioned out-struct.
        raw.check(
            unsafe {
                get_preset(
                    raw.encoder,
                    codec_guid(codec),
                    preset,
                    NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY,
                    &mut preset_config,
                )
            },
            "nvEncGetEncodePresetConfigEx",
        )?;
        let mut config = Box::new(preset_config.presetCfg);
        config.version = CONFIG_VER;
        configure(&mut config, cfg, intra_refresh);

        let mut init = NV_ENC_INITIALIZE_PARAMS {
            version: INITIALIZE_PARAMS_VER,
            encodeGUID: codec_guid(codec),
            presetGUID: preset,
            encodeWidth: cfg.width,
            encodeHeight: cfg.height,
            darWidth: cfg.width,
            darHeight: cfg.height,
            frameRateNum: cfg.fps,
            frameRateDen: 1,
            enableEncodeAsync: 0,
            enablePTD: 1,
            encodeConfig: &mut *config,
            maxEncodeWidth: cfg.width,
            maxEncodeHeight: cfg.height,
            tuningInfo: NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY,
            ..Default::default()
        };
        let initialize = call!(raw.api, nvEncInitializeEncoder);
        // SAFETY: versioned params; `encodeConfig` points into the box, which outlives the call.
        raw.check(
            unsafe { initialize(raw.encoder, &mut init) },
            "nvEncInitializeEncoder",
        )?;

        let mut create = NV_ENC_CREATE_BITSTREAM_BUFFER {
            version: CREATE_BITSTREAM_BUFFER_VER,
            ..Default::default()
        };
        let create_fn = call!(raw.api, nvEncCreateBitstreamBuffer);
        // SAFETY: versioned params on an initialised session.
        raw.check(
            unsafe { create_fn(raw.encoder, &mut create) },
            "nvEncCreateBitstreamBuffer",
        )?;

        let mut normalizer = Normalizer::new(codec);
        if let Some(header) = sequence_header(&raw) {
            normalizer.seed(&header);
        }

        Ok(Self {
            raw,
            gpu: gpu.clone(),
            codec,
            width: cfg.width,
            height: cfg.height,
            keyframe_interval: cfg.keyframe_interval,
            mode: cfg.mode,
            config,
            init,
            bitstream: create.bitstreamBuffer,
            registered: Vec::new(),
            input: InputStage::new(gpu, (cfg.width, cfg.height), cfg.fps),
            normalizer,
            frame_index: 0,
            last_keyframe: None,
        })
    }

    /// Applies one message; frames go to `queue`. Returns false on `Stop`.
    fn handle(&mut self, msg: Msg, queue: &mut VecDeque<Pending>) -> bool {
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
            }
            Msg::Rate { bitrate, fps } => {
                // A refused change leaves the session running at its previous rate; the next
                // estimate from the network tries again.
                let _ = self.reconfigure(bitrate, fps);
            }
            Msg::Stop => return false,
        }
        true
    }

    fn run(mut self, rx: Receiver<Msg>, mut sink: EncodedSink, shared: &Shared) {
        let mut queue: VecDeque<Pending> = VecDeque::new();
        let mut consecutive_failures = 0u32;
        loop {
            // Block for the next message when idle, then take whatever else is already waiting.
            if queue.is_empty() {
                let Ok(m) = rx.recv() else { break };
                if !self.handle(m, &mut queue) {
                    break;
                }
            }
            let mut running = true;
            while running {
                match rx.try_recv() {
                    Ok(m) => running = self.handle(m, &mut queue),
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => running = false,
                }
            }
            if !running {
                break;
            }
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
            let Some(Pending {
                surface,
                timestamp_us,
                keyframe: key,
                submitted,
            }) = queue.pop_front()
            else {
                continue;
            };
            match self.encode(&surface, key) {
                Ok(Some((data, keyframe))) => {
                    consecutive_failures = 0;
                    let now = Instant::now();
                    let encode_us = now
                        .duration_since(submitted)
                        .as_micros()
                        .min(u128::from(u32::MAX)) as u32;
                    shared
                        .stats
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .frame_out(now, encode_us, keyframe);
                    sink(EncodedFrame {
                        codec: self.codec,
                        data,
                        keyframe,
                        width: self.width,
                        height: self.height,
                        timestamp_us,
                        encode_us,
                    });
                }
                Ok(None) => shared
                    .stats
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .dropped(1),
                Err(e) => {
                    shared
                        .stats
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .dropped(1);
                    consecutive_failures += 1;
                    // A lost device, or a session that fails every frame, is reported to the
                    // caller (which can open another, e.g. Media Foundation) instead of going
                    // dark.
                    if !self.gpu.alive() || consecutive_failures >= MAX_CONSECUTIVE_FAILURES {
                        *shared.failed.lock().unwrap_or_else(PoisonError::into_inner) =
                            Some(e.to_string());
                        break;
                    }
                }
            }
        }
    }

    /// Encodes one frame and waits for its bitstream. `None` if the encoder produced nothing.
    fn encode(&mut self, surface: &Surface, mut keyframe: bool) -> Result<Option<(Vec<u8>, bool)>> {
        let safety_due = !self.keyframe_interval.is_zero()
            && self
                .last_keyframe
                .is_none_or(|t| t.elapsed() >= self.keyframe_interval);
        keyframe |= safety_due || self.last_keyframe.is_none();

        let input = self.input.prepare(surface)?;
        let registered = self.register(input.texture())?;
        let api = self.raw.api;
        let map_fn = call!(api, nvEncMapInputResource);
        let unmap_fn = call!(api, nvEncUnmapInputResource);
        let encode_fn = call!(api, nvEncEncodePicture);
        let lock_fn = call!(api, nvEncLockBitstream);
        let unlock_fn = call!(api, nvEncUnlockBitstream);

        let mut map = NV_ENC_MAP_INPUT_RESOURCE {
            version: MAP_INPUT_RESOURCE_VER,
            registeredResource: registered,
            ..Default::default()
        };
        // No explicit device lock: the device is multithread protected, which is what NVENC's
        // D3D11 interface asks of a device shared between threads, and holding the lock across
        // driver calls could deadlock against the driver's own use of it.
        // SAFETY: a registered resource on this session; unmapped below on every path. The
        // texture behind it (`input`) lives until this function returns.
        self.raw.check(
            unsafe { map_fn(self.raw.encoder, &mut map) },
            "nvEncMapInputResource",
        )?;
        let mut pic = NV_ENC_PIC_PARAMS {
            version: PIC_PARAMS_VER,
            inputWidth: self.width,
            inputHeight: self.height,
            inputBuffer: map.mappedResource,
            bufferFmt: map.mappedBufferFmt,
            outputBitstream: self.bitstream,
            pictureStruct: NV_ENC_PIC_STRUCT_FRAME,
            frameIdx: self.frame_index,
            inputTimeStamp: u64::from(self.frame_index),
            encodePicFlags: if keyframe {
                (NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS) as u32
            } else {
                0
            },
            ..Default::default()
        };
        // SAFETY: versioned params; the mapped input and bitstream buffer belong to this session
        // and stay valid until unlocked/unmapped below.
        let status = unsafe { encode_fn(self.raw.encoder, &mut pic) };
        if status != NV_ENC_SUCCESS {
            // SAFETY: undoes the map above.
            unsafe { unmap_fn(self.raw.encoder, map.mappedResource) };
            if status == NV_ENC_ERR_NEED_MORE_INPUT {
                return Ok(None);
            }
            self.raw.check(status, "nvEncEncodePicture")?;
        }
        self.frame_index = self.frame_index.wrapping_add(1);

        let mut lock = NV_ENC_LOCK_BITSTREAM {
            version: LOCK_BITSTREAM_VER,
            outputBitstream: self.bitstream,
            ..Default::default()
        };
        // SAFETY: blocks until the frame is encoded; the buffer is copied out and unlocked before
        // anything else uses it. The input is unmapped after the output is read.
        let result = unsafe {
            let locked = self
                .raw
                .check(lock_fn(self.raw.encoder, &mut lock), "nvEncLockBitstream");
            let data = locked.map(|()| {
                std::slice::from_raw_parts(
                    lock.bitstreamBufferPtr as *const u8,
                    lock.bitstreamSizeInBytes as usize,
                )
                .to_vec()
            });
            if data.is_ok() {
                unlock_fn(self.raw.encoder, self.bitstream);
            }
            unmap_fn(self.raw.encoder, map.mappedResource);
            data
        }?;
        let flagged =
            lock.pictureType == NV_ENC_PIC_TYPE_IDR || lock.pictureType == NV_ENC_PIC_TYPE_I;
        let au = self.normalizer.process(&result, flagged);
        if au.keyframe {
            self.last_keyframe = Some(Instant::now());
        }
        Ok(Some((au.data, au.keyframe)))
    }

    /// The registration handle for `texture`, registering it on first sight.
    fn register(&mut self, texture: &ID3D11Texture2D) -> Result<NV_ENC_REGISTERED_PTR> {
        if let Some(r) = self
            .registered
            .iter()
            .find(|r| r.texture.as_raw() == texture.as_raw())
        {
            return Ok(r.handle);
        }
        if self.registered.len() >= MAX_REGISTERED {
            self.unregister_all();
        }
        let mut reg = NV_ENC_REGISTER_RESOURCE {
            version: REGISTER_RESOURCE_VER,
            resourceType: NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX,
            width: self.width,
            height: self.height,
            pitch: 0,
            subResourceIndex: 0,
            resourceToRegister: texture.as_raw(),
            bufferFormat: NV_ENC_BUFFER_FORMAT_NV12,
            bufferUsage: NV_ENC_INPUT_IMAGE,
            ..Default::default()
        };
        let f = call!(self.raw.api, nvEncRegisterResource);
        // SAFETY: an NV12 texture on the session's device, kept alive in `registered` until
        // it is unregistered.
        self.raw.check(
            unsafe { f(self.raw.encoder, &mut reg) },
            "nvEncRegisterResource",
        )?;
        self.registered.push(Registered {
            texture: texture.clone(),
            handle: reg.registeredResource,
        });
        Ok(reg.registeredResource)
    }

    fn unregister_all(&mut self) {
        if let Some(f) = self.raw.api.0.nvEncUnregisterResource {
            for r in self.registered.drain(..) {
                // SAFETY: each handle was registered on this session and is unmapped.
                unsafe { f(self.raw.encoder, r.handle) };
                drop(r.texture);
            }
        }
        self.registered.clear();
    }

    fn reconfigure(&mut self, bitrate: u64, fps: u32) -> Result<()> {
        set_rate(&mut self.config, bitrate, fps, self.mode);
        self.init.frameRateNum = fps;
        self.init.encodeConfig = &mut *self.config;
        let mut params = NV_ENC_RECONFIGURE_PARAMS {
            version: RECONFIGURE_PARAMS_VER,
            // SAFETY: plain C data (no Drop, no ownership): a byte copy is the C semantics.
            reInitEncodeParams: unsafe { std::ptr::read(&self.init) },
            ..Default::default()
        };
        params.set_resetEncoder(0);
        params.set_forceIDR(0);
        let f = call!(self.raw.api, nvEncReconfigureEncoder);
        // SAFETY: versioned params; `encodeConfig` points into the boxed config.
        self.raw.check(
            unsafe { f(self.raw.encoder, &mut params) },
            "nvEncReconfigureEncoder",
        )
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.unregister_all();
        if let Some(f) = self.raw.api.0.nvEncDestroyBitstreamBuffer {
            // SAFETY: created on this session, destroyed once, before the session itself.
            unsafe { f(self.raw.encoder, self.bitstream) };
        }
        // `raw` destroys the session after this.
    }
}

/// VBV in frames: one keyframe can take this many frames' worth of bits. Short keeps network
/// bursts (and so latency) small; detail mode allows more so a text keyframe comes out sharp.
fn vbv_frames(mode: ContentMode) -> u64 {
    match mode {
        ContentMode::Motion => 4,
        ContentMode::Detail => 10,
    }
}

fn set_rate(config: &mut NV_ENC_CONFIG, bitrate: u64, fps: u32, mode: ContentMode) {
    let bitrate = bitrate.min(u64::from(u32::MAX));
    let rc = &mut config.rcParams;
    rc.averageBitRate = bitrate as u32;
    rc.maxBitRate = bitrate as u32;
    let vbv = (bitrate * vbv_frames(mode) / u64::from(fps.max(1))).min(u64::from(u32::MAX)) as u32;
    rc.vbvBufferSize = vbv;
    rc.vbvInitialDelay = vbv;
}

fn configure(config: &mut NV_ENC_CONFIG, cfg: &EncoderConfig, intra_refresh: bool) {
    config.gopLength = NVENC_INFINITE_GOPLENGTH;
    config.frameIntervalP = 1; // no B-frames
    config.rcParams.rateControlMode = NV_ENC_PARAMS_RC_CBR;
    config.rcParams.set_enableLookahead(0);
    set_rate(config, cfg.bitrate_bps, cfg.fps, cfg.mode);
    let refresh_period = cfg.fps.max(1) * 2;
    let refresh_count = (cfg.fps / 2).max(1);
    // SAFETY: the union arm written matches the codec this config is for.
    unsafe {
        match cfg.codec {
            Codec::H264 => {
                config.profileGUID = H264_PROFILE_HIGH;
                let h = &mut config.encodeCodecConfig.h264Config;
                h.idrPeriod = NVENC_INFINITE_GOPLENGTH;
                h.set_repeatSPSPPS(1);
                h.set_disableSPSPPS(0);
                h.set_outputAUD(0);
                h.set_enableFillerDataInsertion(0);
                h.sliceMode = 0;
                h.sliceModeData = 0;
                h.chromaFormatIDC = 1;
                bt709(&mut h.h264VUIParameters);
                if intra_refresh {
                    h.set_enableIntraRefresh(1);
                    h.intraRefreshPeriod = refresh_period;
                    h.intraRefreshCnt = refresh_count;
                }
            }
            Codec::Hevc => {
                config.profileGUID = HEVC_PROFILE_MAIN;
                let h = &mut config.encodeCodecConfig.hevcConfig;
                h.idrPeriod = NVENC_INFINITE_GOPLENGTH;
                h.set_repeatSPSPPS(1);
                h.set_disableSPSPPS(0);
                h.set_outputAUD(0);
                h.set_enableFillerDataInsertion(0);
                h.sliceMode = 0;
                h.sliceModeData = 0;
                h.set_chromaFormatIDC(1);
                h.set_pixelBitDepthMinus8(0);
                bt709(&mut h.hevcVUIParameters);
                if intra_refresh {
                    h.set_enableIntraRefresh(1);
                    h.intraRefreshPeriod = refresh_period;
                    h.intraRefreshCnt = refresh_count;
                }
            }
            Codec::Av1 => {
                config.profileGUID = AV1_PROFILE_MAIN;
                let a = &mut config.encodeCodecConfig.av1Config;
                a.idrPeriod = NVENC_INFINITE_GOPLENGTH;
                a.set_repeatSeqHdr(1);
                a.set_disableSeqHdr(0);
                a.set_outputAnnexBFormat(0); // low-overhead OBUs with size fields
                a.set_enableBitstreamPadding(0);
                a.set_chromaFormatIDC(1);
                a.set_inputPixelBitDepthMinus8(0);
                a.set_pixelBitDepthMinus8(0);
                a.colorPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709;
                a.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709;
                a.matrixCoefficients = NV_ENC_VUI_MATRIX_COEFFS_BT709;
                a.colorRange = 0;
                if intra_refresh {
                    a.set_enableIntraRefresh(1);
                    a.intraRefreshPeriod = refresh_period;
                    a.intraRefreshCnt = refresh_count;
                }
            }
        }
    }
}

/// BT.709 limited range in the VUI, matching what the video processor produced.
fn bt709(vui: &mut NV_ENC_CONFIG_H264_VUI_PARAMETERS) {
    vui.videoSignalTypePresentFlag = 1;
    vui.videoFormat = NV_ENC_VUI_VIDEO_FORMAT_UNSPECIFIED;
    vui.videoFullRangeFlag = 0;
    vui.colourDescriptionPresentFlag = 1;
    vui.colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709;
    vui.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709;
    vui.colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT709;
}

/// The session's SPS/PPS (VPS) or AV1 sequence header, to re-send if a keyframe lacks it.
fn sequence_header(raw: &RawSession) -> Option<Vec<u8>> {
    let f = raw.api.0.nvEncGetSequenceParams?;
    let mut buf = vec![0u8; 1024];
    let mut size = 0u32;
    let mut payload = NV_ENC_SEQUENCE_PARAM_PAYLOAD {
        version: SEQUENCE_PARAM_PAYLOAD_VER,
        inBufferSize: buf.len() as u32,
        spsppsBuffer: buf.as_mut_ptr().cast(),
        outSPSPPSPayloadSize: &mut size,
        ..Default::default()
    };
    // SAFETY: the buffer and size out-pointer outlive the call; the driver writes at most
    // `inBufferSize` bytes.
    let status = unsafe { f(raw.encoder, &mut payload) };
    if status != NV_ENC_SUCCESS {
        return None;
    }
    buf.truncate((size as usize).min(1024));
    Some(buf)
}
