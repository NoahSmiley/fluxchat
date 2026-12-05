//! VideoToolbox hardware encoding: one `VTCompressionSession` per stream resolution, in
//! low-latency mode (frame-level rate control, no reordering, one frame in, one access unit
//! out), producing Annex B for H.264 and HEVC and OBU temporal units for AV1.

use std::collections::VecDeque;
use std::ffi::c_void;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::cf::{self, Cf, Dict};
use super::ffi::*;
use crate::{
    Codec, EncodedFrame, EncodedSink, Encoder, EncoderConfig, EncoderStats, Frame, Result,
    StreamError,
};

pub(crate) fn codec_type(codec: Codec) -> u32 {
    match codec {
        Codec::H264 => kCMVideoCodecType_H264,
        Codec::Hevc => kCMVideoCodecType_HEVC,
        Codec::Av1 => kCMVideoCodecType_AV1,
    }
}

/// What the output callback needs: shared with VideoToolbox's callback thread through the
/// session's refcon. Freed only after the session is invalidated (no callback can follow).
struct Shared {
    codec: Codec,
    sink: Mutex<EncodedSink>,
    /// Frames handed to the session and not yet called back, by sequence number.
    pending: Mutex<VecDeque<Pending>>,
    frames_in: AtomicU64,
    frames_out: AtomicU64,
    frames_dropped: AtomicU64,
    keyframes: AtomicU64,
    /// Encode times (microseconds) over the last second.
    times: Mutex<VecDeque<(Instant, u32)>>,
    /// Reused for each access unit's raw bytes.
    scratch: Mutex<Vec<u8>>,
}

struct Pending {
    seq: u64,
    timestamp_us: i64,
    submitted: Instant,
}

/// A hardware encoder session.
pub struct VtEncoder {
    session: VTCompressionSessionRef,
    shared: *const Shared,
    config: EncoderConfig,
    force_key: Dict,
    seq: u64,
    last_pts: i64,
    rate: (u64, u32),
    low_latency: bool,
}

// SAFETY: VTCompressionSession may be driven from any thread (one at a time, which `&mut self`
// guarantees); `Shared` is only touched through its mutexes and atomics.
unsafe impl Send for VtEncoder {}

fn status(what: &str, r: OSStatus) -> Result<()> {
    if r == 0 {
        Ok(())
    } else {
        Err(StreamError::Platform(format!(
            "{what} failed (OSStatus {r})"
        )))
    }
}

/// Sets a session property, logging (not failing) when this encoder doesn't support it.
///
/// # Safety
/// `session` must be a live compression session and `key`/`value` CF objects.
unsafe fn set_prop(
    session: VTCompressionSessionRef,
    name: &str,
    key: CFStringRef,
    value: CFTypeRef,
) {
    let r = VTSessionSetProperty(session, key, value);
    if r != 0 {
        log::debug!("VideoToolbox: {name} not applied (OSStatus {r})");
    }
}

/// Sets a session property by its key's name (the key constants are CFStrings holding their
/// own names), so keys newer than the oldest macOS this runs on need no link-time symbol.
///
/// # Safety
/// `session` must be a live compression session and `value` a CF object.
unsafe fn set_named(session: VTCompressionSessionRef, name: &str, value: CFTypeRef) {
    let key = cf::string(name);
    let r = VTSessionSetProperty(session, key.as_ptr(), value);
    if r != 0 {
        log::debug!("VideoToolbox: {name} not applied (OSStatus {r})");
    }
}

/// `FLUX_STREAM_VT_*` measurement switches (vt_bench, the stream harness): a number.
fn knob(name: &str) -> Option<f64> {
    std::env::var(name).ok().and_then(|v| v.parse().ok())
}

impl VtEncoder {
    pub fn new(config: &EncoderConfig, out: EncodedSink) -> Result<VtEncoder> {
        let shared = Box::into_raw(Box::new(Shared {
            codec: config.codec,
            sink: Mutex::new(out),
            pending: Mutex::new(VecDeque::new()),
            frames_in: AtomicU64::new(0),
            frames_out: AtomicU64::new(0),
            frames_dropped: AtomicU64::new(0),
            keyframes: AtomicU64::new(0),
            times: Mutex::new(VecDeque::new()),
            scratch: Mutex::new(Vec::new()),
        }));
        let low_latency = use_low_latency_mode(config);
        let session = match create_session(config, low_latency, shared as *mut c_void) {
            Ok(s) => s,
            Err(e) => {
                // SAFETY: no session was created, so nothing else holds `shared`.
                drop(unsafe { Box::from_raw(shared) });
                return Err(e);
            }
        };
        let mut force_key = Dict::new();
        // SAFETY: VideoToolbox's constant key.
        unsafe { force_key.set_bool(kVTEncodeFrameOptionKey_ForceKeyFrame, true) };
        let mut enc = VtEncoder {
            session,
            shared,
            config: config.clone(),
            force_key,
            seq: 0,
            last_pts: i64::MIN,
            rate: (0, 0),
            low_latency,
        };
        enc.configure()?;
        log::info!(
            "VideoToolbox {:?} {}x{}@{} ({})",
            config.codec,
            config.width,
            config.height,
            config.fps,
            if low_latency {
                "low-latency rate control"
            } else {
                "speed priority"
            }
        );
        Ok(enc)
    }

    fn shared(&self) -> &Shared {
        // SAFETY: `shared` lives until Drop, after the session is gone.
        unsafe { &*self.shared }
    }

    fn configure(&mut self) -> Result<()> {
        let c = self.config.clone();
        let s = self.session;
        // SAFETY: a live session; CF constants and objects we own for the call.
        unsafe {
            set_prop(
                s,
                "RealTime",
                kVTCompressionPropertyKey_RealTime,
                cf::boolean(true),
            );
            set_prop(
                s,
                "AllowFrameReordering",
                kVTCompressionPropertyKey_AllowFrameReordering,
                cf::boolean(false),
            );
            let zero = cf::number_i64(0);
            set_prop(
                s,
                "MaxFrameDelayCount",
                kVTCompressionPropertyKey_MaxFrameDelayCount,
                zero.as_ptr(),
            );
            let profile = match c.codec {
                // Constrained High: CABAC and 8x8 transforms, no B-frames; what the
                // low-latency H.264 encoder supports besides Constrained Baseline.
                Codec::H264 => Some(kVTProfileLevel_H264_ConstrainedHigh_AutoLevel),
                Codec::Hevc => Some(kVTProfileLevel_HEVC_Main_AutoLevel),
                Codec::Av1 => None,
            };
            if let Some(p) = profile {
                set_prop(s, "ProfileLevel", kVTCompressionPropertyKey_ProfileLevel, p);
            }
            if c.codec == Codec::H264 {
                set_prop(
                    s,
                    "H264EntropyMode",
                    kVTCompressionPropertyKey_H264EntropyMode,
                    kVTH264EntropyMode_CABAC,
                );
            }
            set_prop(
                s,
                "AllowOpenGOP",
                kVTCompressionPropertyKey_AllowOpenGOP,
                cf::boolean(false),
            );
            // Keyframes come when asked; this is only the safety net.
            let secs = c.keyframe_interval.as_secs_f64().max(1.0);
            let frames = cf::number_i64((secs * c.fps.max(1) as f64) as i64);
            set_prop(
                s,
                "MaxKeyFrameInterval",
                kVTCompressionPropertyKey_MaxKeyFrameInterval,
                frames.as_ptr(),
            );
            let dur = cf::number_f64(secs);
            set_prop(
                s,
                "MaxKeyFrameIntervalDuration",
                kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration,
                dur.as_ptr(),
            );
            set_prop(
                s,
                "MaximizePowerEfficiency",
                kVTCompressionPropertyKey_MaximizePowerEfficiency,
                cf::boolean(false),
            );
            // Outside low-latency mode the engine is told to hurry (it then halves HEVC's
            // time per frame); inside it the setting changes nothing.
            let speed = knob("FLUX_STREAM_VT_SPEED").map_or(!self.low_latency, |v| v != 0.0);
            set_prop(
                s,
                "PrioritizeEncodingSpeedOverQuality",
                kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality,
                cf::boolean(speed),
            );
            if knob("FLUX_STREAM_VT_RTFPS").is_some_and(|v| v != 0.0) {
                let f = cf::number_f64(c.fps.max(1) as f64);
                set_named(s, "MaximumRealTimeFrameRate", f.as_ptr());
            }
            if let Some(qp) = knob("FLUX_STREAM_VT_MAXQP") {
                let q = cf::number_i64(qp as i64);
                set_named(s, "MaxAllowedFrameQP", q.as_ptr());
            }
            if let Some(qp) = min_qp(&c, self.low_latency) {
                let q = cf::number_i64(qp as i64);
                set_named(s, "MinAllowedFrameQP", q.as_ptr());
            }
            set_prop(
                s,
                "ColorPrimaries",
                kVTCompressionPropertyKey_ColorPrimaries,
                kCVImageBufferColorPrimaries_ITU_R_709_2,
            );
            set_prop(
                s,
                "TransferFunction",
                kVTCompressionPropertyKey_TransferFunction,
                kCVImageBufferTransferFunction_ITU_R_709_2,
            );
            set_prop(
                s,
                "YCbCrMatrix",
                kVTCompressionPropertyKey_YCbCrMatrix,
                kCVImageBufferYCbCrMatrix_ITU_R_709_2,
            );
        }
        self.set_rate(c.bitrate_bps, c.fps)?;
        // SAFETY: a live session.
        status("VTCompressionSessionPrepareToEncodeFrames", unsafe {
            VTCompressionSessionPrepareToEncodeFrames(s)
        })
    }

    pub fn config(&self) -> &EncoderConfig {
        &self.config
    }
}

/// The quality ceiling (lowest QP a frame may use): 20 for HEVC in the normal mode, none
/// otherwise; `FLUX_STREAM_VT_MINQP` overrides it (0: none), for measurements.
///
/// The normal mode's rate control gives a keyframe at a high target whatever the window
/// allows: 641 to 731 KB at 30 Mbps for 2560x1440 (vt_bench, a keyframe every half second),
/// 671 to 730 KB at 35 Mbps for 3456x2234, against 33 KB for the frames between. Each is a burst
/// that every frame behind it waits for when a viewer joins. A tighter data rate limit does not
/// bound a single frame (a second pair of one frame interval still let 457 to 609 KB through),
/// and a ceiling set for the keyframe alone stays in force for the frames after it. With the
/// ceiling at 20 the same keyframes are 453 to 564 KB and 575 to 626 KB, and below about 10
/// Mbps at 2560x1440, where frames never reach QP 20, nothing changes. It also stops the frames
/// between keyframes at that quality (33 to 19 KB at 30 Mbps): the stream harness's decoded
/// picture measured 46.5 to 47.1 dB PSNR against 47.2 to 49.6 without, all well past the point
/// where a difference shows.
fn min_qp(config: &EncoderConfig, low_latency: bool) -> Option<u32> {
    match knob("FLUX_STREAM_VT_MINQP") {
        Some(qp) if qp > 0.0 => Some(qp as u32),
        Some(_) => None,
        None => (!low_latency && config.codec == Codec::Hevc).then_some(20),
    }
}

/// Whether a session runs VideoToolbox's low-latency rate control: for H.264 (and AV1), not
/// for HEVC; `FLUX_STREAM_VT=ll` or `fast` picks one for every codec (for measurements).
///
/// Measured on an M4 Pro (crates/flux-stream/examples/vt_bench.rs), the normal mode with speed
/// priority encodes HEVC twice as fast: 4.9 against 8.4 ms per 2560x1440 frame (low-latency
/// HEVC is at its limit at 120 fps), 9.2 against 19.4 ms at 3456x2234, where low-latency HEVC
/// manages 60 fps only with two frames in flight and nothing to spare. Its rate control, with
/// the tighter data rate limit below, follows a falling target within a second (30 to 4 Mbps:
/// 3.8, 4.2, 3.9 Mbps the next three seconds) and spends what the content needs rather than
/// the whole target. H.264 is no faster in that mode and overshoots a low target two to four
/// times, so it stays in low-latency mode, which holds every second to the target by dropping
/// frames.
pub(crate) fn use_low_latency_mode(config: &EncoderConfig) -> bool {
    match std::env::var("FLUX_STREAM_VT").as_deref() {
        Ok("fast") => false,
        Ok("ll") => true,
        _ => config.codec != Codec::Hevc,
    }
}

/// Creates a hardware compression session, in low-latency mode when `low_latency`.
fn create_session(
    config: &EncoderConfig,
    low_latency: bool,
    refcon: *mut c_void,
) -> Result<VTCompressionSessionRef> {
    let mut spec = Dict::new();
    // SAFETY: VideoToolbox's constant keys.
    unsafe {
        if low_latency {
            spec.set_bool(
                kVTVideoEncoderSpecification_EnableLowLatencyRateControl,
                true,
            );
        }
        spec.set_bool(
            kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder,
            true,
        );
    }
    let mut session = std::ptr::null_mut();
    // SAFETY: valid arguments; the session comes back +1.
    let r = unsafe {
        VTCompressionSessionCreate(
            kCFAllocatorDefault,
            config.width as i32,
            config.height as i32,
            codec_type(config.codec),
            spec.as_ptr(),
            std::ptr::null(),
            kCFAllocatorDefault,
            Some(output_callback),
            refcon,
            &mut session,
        )
    };
    if r != 0 || session.is_null() {
        log::debug!(
            "VTCompressionSessionCreate {:?} {}x{}: OSStatus {r}",
            config.codec,
            config.width,
            config.height
        );
        return Err(StreamError::NoHardwareEncoder(
            config.codec,
            config.width,
            config.height,
            config.fps,
        ));
    }
    Ok(session)
}

impl Encoder for VtEncoder {
    fn encode(&mut self, frame: &Frame, force_keyframe: bool) -> Result<()> {
        // Presentation times must rise strictly.
        let pts = frame.timestamp_us.max(self.last_pts.saturating_add(1));
        self.last_pts = pts;
        self.seq += 1;
        let seq = self.seq;
        let shared = self.shared();
        shared.pending.lock().unwrap().push_back(Pending {
            seq,
            timestamp_us: frame.timestamp_us,
            submitted: Instant::now(),
        });
        shared.frames_in.fetch_add(1, Ordering::Relaxed);
        let props = if force_keyframe {
            self.force_key.as_ptr()
        } else {
            std::ptr::null()
        };
        let mut flags = 0u32;
        // SAFETY: a live session and pixel buffer; `seq` travels as the frame refcon (a
        // number, not a pointer), matched against `pending` in the callback.
        let r = unsafe {
            VTCompressionSessionEncodeFrame(
                self.session,
                frame.surface.as_ptr(),
                CMTime::micros(pts),
                CMTime::INVALID,
                props,
                seq as usize as *mut c_void,
                &mut flags,
            )
        };
        if r != 0 {
            // The callback never runs for a frame the session refused.
            let mut pending = shared.pending.lock().unwrap();
            if let Some(i) = pending.iter().position(|p| p.seq == seq) {
                pending.remove(i);
            }
            shared.frames_dropped.fetch_add(1, Ordering::Relaxed);
            return status("VTCompressionSessionEncodeFrame", r);
        }
        Ok(())
    }

    fn set_rate(&mut self, bitrate_bps: u64, fps: u32) -> Result<()> {
        if (bitrate_bps, fps) == self.rate {
            return Ok(());
        }
        self.rate = (bitrate_bps, fps);
        self.config.bitrate_bps = bitrate_bps;
        let s = self.session;
        let avg = cf::number_i64(bitrate_bps.min(i64::MAX as u64) as i64);
        // Low-latency mode: at most 2x the average over any second, room for a keyframe and
        // the frames after it (a tighter limit makes it drop the frames after a keyframe to pay
        // for it). The normal mode follows its average loosely, so it gets a hard 1.5x over a
        // quarter second: it then tracks a falling target within a second.
        let (factor, window) = if self.low_latency {
            (2.0, 1.0)
        } else {
            (1.5, 0.25)
        };
        let factor = knob("FLUX_STREAM_VT_LIMIT").unwrap_or(factor);
        let window = knob("FLUX_STREAM_VT_WINDOW").unwrap_or(window);
        let bytes = cf::number_i64((bitrate_bps as f64 * factor * window / 8.0) as i64);
        let one = cf::number_f64(window);
        let limits = cf::array(&[bytes.as_ptr(), one.as_ptr()]);
        // SAFETY: a live session and CF objects owned for the call.
        unsafe {
            status(
                "AverageBitRate",
                VTSessionSetProperty(s, kVTCompressionPropertyKey_AverageBitRate, avg.as_ptr()),
            )?;
            set_prop(
                s,
                "DataRateLimits",
                kVTCompressionPropertyKey_DataRateLimits,
                limits.as_ptr(),
            );
            if fps > 0 {
                self.config.fps = fps;
                let f = cf::number_f64(fps as f64);
                set_prop(
                    s,
                    "ExpectedFrameRate",
                    kVTCompressionPropertyKey_ExpectedFrameRate,
                    f.as_ptr(),
                );
            }
        }
        Ok(())
    }

    fn stats(&self) -> EncoderStats {
        let s = self.shared();
        let (mean, max) = {
            let mut t = s.times.lock().unwrap();
            prune(&mut t);
            let n = t.len().max(1) as u64;
            let sum: u64 = t.iter().map(|(_, us)| *us as u64).sum();
            (
                (sum / n) as u32,
                t.iter().map(|(_, us)| *us).max().unwrap_or(0),
            )
        };
        EncoderStats {
            frames_in: s.frames_in.load(Ordering::Relaxed),
            frames_out: s.frames_out.load(Ordering::Relaxed),
            frames_dropped: s.frames_dropped.load(Ordering::Relaxed),
            keyframes: s.keyframes.load(Ordering::Relaxed),
            encode_us_mean: mean,
            encode_us_max: max,
        }
    }
}

fn prune(t: &mut VecDeque<(Instant, u32)>) {
    let now = Instant::now();
    while t
        .front()
        .is_some_and(|(at, _)| now.duration_since(*at) > Duration::from_secs(1))
    {
        t.pop_front();
    }
}

impl Drop for VtEncoder {
    fn drop(&mut self) {
        // SAFETY: flush (every pending callback runs), then tear the session down; after
        // that no callback can touch `shared`, so it is freed last.
        unsafe {
            VTCompressionSessionCompleteFrames(self.session, CMTime::INVALID);
            VTCompressionSessionInvalidate(self.session);
            CFRelease(self.session as CFTypeRef);
            drop(Box::from_raw(self.shared as *mut Shared));
        }
    }
}

extern "C" fn output_callback(
    refcon: *mut c_void,
    frame_refcon: *mut c_void,
    status: OSStatus,
    info_flags: u32,
    sample_buffer: CMSampleBufferRef,
) {
    // A panic must not unwind into VideoToolbox.
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // SAFETY: refcon is the `Shared` of a session that is still alive (callbacks stop
        // before it is freed).
        let shared = unsafe { &*(refcon as *const Shared) };
        on_output(
            shared,
            frame_refcon as usize as u64,
            status,
            info_flags,
            sample_buffer,
        );
    }));
}

fn on_output(shared: &Shared, seq: u64, status: OSStatus, flags: u32, sbuf: CMSampleBufferRef) {
    let pending = {
        let mut p = shared.pending.lock().unwrap();
        match p.iter().position(|x| x.seq == seq) {
            Some(i) => p.remove(i),
            None => None,
        }
    };
    let Some(pending) = pending else {
        return;
    };
    let encode_us = pending
        .submitted
        .elapsed()
        .as_micros()
        .min(u32::MAX as u128) as u32;
    if status != 0 || flags & kVTEncodeInfo_FrameDropped != 0 || sbuf.is_null() {
        shared.frames_dropped.fetch_add(1, Ordering::Relaxed);
        log::warn!("VideoToolbox dropped a frame (status {status}, flags {flags:#x})");
        return;
    }
    let mut scratch = shared.scratch.lock().unwrap();
    // SAFETY: a valid sample buffer for the duration of the callback.
    let au = unsafe { access_unit(shared.codec, sbuf, &mut scratch) };
    drop(scratch);
    let Some((data, keyframe, width, height)) = au else {
        shared.frames_dropped.fetch_add(1, Ordering::Relaxed);
        log::warn!("VideoToolbox produced an access unit that could not be read");
        return;
    };
    shared.frames_out.fetch_add(1, Ordering::Relaxed);
    if keyframe {
        shared.keyframes.fetch_add(1, Ordering::Relaxed);
    }
    {
        let mut t = shared.times.lock().unwrap();
        t.push_back((Instant::now(), encode_us));
        prune(&mut t);
    }
    let frame = EncodedFrame {
        codec: shared.codec,
        data,
        keyframe,
        width,
        height,
        timestamp_us: pending.timestamp_us,
        encode_us,
    };
    (shared.sink.lock().unwrap())(frame);
}

const START_CODE: [u8; 4] = [0, 0, 0, 1];

/// Reads one encoded sample: its bytes as Annex B (H.264, HEVC; parameter sets in front of
/// every keyframe) or as an OBU temporal unit (AV1; the sequence header in front of every
/// keyframe), whether it is a keyframe, and its size.
///
/// # Safety
/// `sbuf` must be a valid, ready sample buffer.
unsafe fn access_unit(
    codec: Codec,
    sbuf: CMSampleBufferRef,
    raw: &mut Vec<u8>,
) -> Option<(Vec<u8>, bool, u32, u32)> {
    let desc = CMSampleBufferGetFormatDescription(sbuf);
    if desc.is_null() {
        return None;
    }
    let dims = CMVideoFormatDescriptionGetDimensions(desc);
    let keyframe = is_sync(sbuf);
    let block = CMSampleBufferGetDataBuffer(sbuf);
    if block.is_null() {
        return None;
    }
    let len = CMBlockBufferGetDataLength(block);
    raw.clear();
    raw.resize(len, 0);
    if CMBlockBufferCopyDataBytes(block, 0, len, raw.as_mut_ptr() as *mut c_void) != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(len + 256);
    match codec {
        Codec::H264 | Codec::Hevc => {
            let get = if codec == Codec::H264 {
                CMVideoFormatDescriptionGetH264ParameterSetAtIndex
            } else {
                CMVideoFormatDescriptionGetHEVCParameterSetAtIndex
            };
            let (mut count, mut nal_len) = (0usize, 0i32);
            if get(
                desc,
                0,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut count,
                &mut nal_len,
            ) != 0
            {
                return None;
            }
            if keyframe {
                for i in 0..count {
                    let (mut p, mut n) = (std::ptr::null(), 0usize);
                    if get(
                        desc,
                        i,
                        &mut p,
                        &mut n,
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                    ) == 0
                        && !p.is_null()
                    {
                        out.extend_from_slice(&START_CODE);
                        out.extend_from_slice(std::slice::from_raw_parts(p, n));
                    }
                }
            }
            if !avcc_to_annexb(raw, nal_len.clamp(1, 4) as usize, &mut out) {
                return None;
            }
        }
        Codec::Av1 => {
            // VideoToolbox's AV1 samples are already a temporal unit of OBUs with sizes; the
            // sequence header lives in the format description's av1C box (configOBUs after
            // its 4-byte header). Untested: no Apple chip so far encodes AV1 in hardware.
            if keyframe {
                if let Some(config) = av1_config_obus(desc) {
                    out.extend_from_slice(&config);
                }
            }
            out.extend_from_slice(raw);
        }
    }
    Some((
        out,
        keyframe,
        dims.width.max(0) as u32,
        dims.height.max(0) as u32,
    ))
}

/// A sample is a sync sample (keyframe) unless its attachments say NotSync.
unsafe fn is_sync(sbuf: CMSampleBufferRef) -> bool {
    let attachments = CMSampleBufferGetSampleAttachmentsArray(sbuf, 0);
    if attachments.is_null() || CFArrayGetCount(attachments) == 0 {
        return true;
    }
    let dict = CFArrayGetValueAtIndex(attachments, 0);
    let not_sync = CFDictionaryGetValue(dict, kCMSampleAttachmentKey_NotSync);
    !cf::get_bool(not_sync).unwrap_or(false)
}

/// Length-prefixed NAL units to start-code-prefixed ones. False on a malformed sample.
pub(crate) fn avcc_to_annexb(raw: &[u8], nal_len: usize, out: &mut Vec<u8>) -> bool {
    let mut i = 0;
    while i + nal_len <= raw.len() {
        let mut n = 0usize;
        for b in &raw[i..i + nal_len] {
            n = (n << 8) | *b as usize;
        }
        i += nal_len;
        if n == 0 || i + n > raw.len() {
            return false;
        }
        out.extend_from_slice(&START_CODE);
        out.extend_from_slice(&raw[i..i + n]);
        i += n;
    }
    i == raw.len()
}

unsafe fn av1_config_obus(desc: CMFormatDescriptionRef) -> Option<Vec<u8>> {
    // kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms -> { "av1C": data }
    extern "C" {
        static kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms: CFStringRef;
        fn CFDataGetLength(d: CFTypeRef) -> CFIndex;
        fn CFDataGetBytePtr(d: CFTypeRef) -> *const u8;
    }
    let atoms = CMFormatDescriptionGetExtension(
        desc,
        kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms,
    );
    if atoms.is_null() {
        return None;
    }
    let key = Cf::from_create(CFStringCreateWithBytes(
        kCFAllocatorDefault,
        b"av1C".as_ptr(),
        4,
        kCFStringEncodingUTF8,
        0,
    ))?;
    let data = CFDictionaryGetValue(atoms, key.as_ptr());
    if data.is_null() {
        return None;
    }
    let n = CFDataGetLength(data) as usize;
    let bytes = std::slice::from_raw_parts(CFDataGetBytePtr(data), n);
    (n > 4).then(|| bytes[4..].to_vec())
}

#[cfg(test)]
mod tests {
    use super::avcc_to_annexb;

    #[test]
    fn length_prefixed_units_become_annex_b() {
        let mut raw = vec![0, 0, 0, 2, 0x65, 0x88, 0, 0, 1, 2];
        raw.extend([0x41; 258]);
        let mut out = Vec::new();
        assert!(avcc_to_annexb(&raw, 4, &mut out));
        assert_eq!(out[..10], [0, 0, 0, 1, 0x65, 0x88, 0, 0, 0, 1]);
        assert_eq!(out.len(), 10 + 258);
        // Too long, a stray byte, an empty unit.
        for bad in [&[0, 0, 0, 9, 1][..], &[0, 0, 0, 1, 0x41, 7], &[0, 0, 0, 0]] {
            assert!(!avcc_to_annexb(bad, 4, &mut Vec::new()));
        }
    }
}
