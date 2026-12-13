//! Flux additions to webrtc-sys (see `include/livekit/flux.h`): remote audio
//! pulled on the device clock, field trials set at run time, and the
//! pre-encoded stream's bitrates and keyframes. The Opus FEC floor, NetEq's
//! resume rule, DSCP and Opus NACK need no calls. Plain C ABI, no cxx.

extern "C" {
    fn flux_claim_playout_clock() -> bool;
    fn flux_release_playout_clock();
    fn flux_pull_playout() -> bool;
    fn flux_set_field_trial(key: *const std::ffi::c_char, value: *const std::ffi::c_char);
    fn flux_set_video_start_bitrate(kbps: u32);
    fn flux_set_video_max_bitrate(kbps: u32);
    fn flux_take_urgent_keyframe() -> bool;
    fn flux_primed_state() -> u32;
    fn flux_set_lower_layer(data: *const u8, len: usize, keyframe: bool, width: u32, height: u32);
    fn flux_take_layer_keyframe(layer: u32) -> u32;
    fn flux_layer_count() -> u32;
    fn flux_layer_rate_bps(layer: u32) -> u32;
}

/// The start bitrate (kbps) for video senders negotiated from now on (0: libwebrtc's own),
/// put on the video codecs of the remote answer, so the bandwidth estimator starts there
/// instead of at 300 kbps whatever the codec. Set it around one publication only: a start
/// in a later renegotiation would restart a converged estimator.
pub fn set_video_start_bitrate(kbps: u32) {
    // SAFETY: stores an atomic.
    unsafe { flux_set_video_start_bitrate(kbps) }
}

/// The max bitrate (kbps) for video senders negotiated from now on (0: libwebrtc's, which
/// caps bandwidth probes at 5 Mbps, so a probe result drags a higher estimate down to it).
/// Kept for the whole stream: every renegotiation's answer carries it.
pub fn set_video_max_bitrate(kbps: u32) {
    // SAFETY: stores an atomic.
    unsafe { flux_set_video_max_bitrate(kbps) }
}

/// Whether the pass-through encoder needed a keyframe at once since the last call, because its
/// reference chain broke.
pub fn take_urgent_keyframe() -> bool {
    // SAFETY: an atomic exchange.
    unsafe { flux_take_urgent_keyframe() }
}

/// Empty access units the pass-through encoder has taken so far, and whether it had a rate
/// above zero for the latest. A pre-encoded sender starts on a real encoder (which drops what
/// it is given) and moves onto the pass-through only once WebRTC has a rate for it, with the
/// next frame: hand in empty access units (nothing is sent for them, and each carries the
/// pass-through's rate back to the source) until one reaches the pass-through with a rate,
/// then the first keyframe. See `include/livekit/flux.h`, `NotePrimed`.
pub fn primed_state() -> (u32, bool) {
    // SAFETY: an atomic load.
    let state = unsafe { flux_primed_state() };
    (state >> 1, state & 1 != 0)
}

/// The lower simulcast layer's access unit for the frame this thread hands in next
/// (`NativeVideoSource::capture_encoded_frame` right after, on the same thread): it goes out on
/// the simulcast stream below the frame's own. Copied; an empty `data` clears it.
pub fn set_lower_layer(data: &[u8], keyframe: bool, width: u32, height: u32) {
    // SAFETY: the bytes are copied before this returns.
    unsafe { flux_set_lower_layer(data.as_ptr(), data.len(), keyframe, width, height) }
}

/// The lower layer and the top one, for [`take_layer_keyframe`] and [`layer_rate_bps`] (whatever
/// their order among the publication's simulcast streams).
pub const LOWER_LAYER: u32 = 0;
pub const TOP_LAYER: u32 = 1;

/// Whether layer `layer` ([`LOWER_LAYER`]; the top layer's go through the source) needed a
/// keyframe since the last call, and whether at once (its reference chain broke):
/// `(asked, urgent)`.
pub fn take_layer_keyframe(layer: u32) -> (bool, bool) {
    // SAFETY: an atomic exchange.
    let bits = unsafe { flux_take_layer_keyframe(layer) };
    (bits & 1 != 0, bits & 2 != 0)
}

/// The simulcast streams the pass-through sends (0 before it is set up, 1 for one layer).
pub fn layer_count() -> u32 {
    // SAFETY: an atomic load.
    unsafe { flux_layer_count() }
}

/// Layer `layer`'s bitrate from WebRTC's allocation, bits a second (0: not sent).
pub fn layer_rate_bps(layer: u32) -> u32 {
    // SAFETY: an atomic load.
    unsafe { flux_layer_rate_bps(layer) }
}

/// Sets field trial `key` to `value` (libwebrtc's format; empty clears it) for peer
/// connections and video streams created from now on, ahead of the factory's own trials.
pub fn set_field_trial(key: &str, value: &str) {
    let k = std::ffi::CString::new(key.replace('\0', "")).unwrap_or_default();
    let v = std::ffi::CString::new(value.replace('\0', "")).unwrap_or_default();
    // SAFETY: both strings are copied before this returns.
    unsafe { flux_set_field_trial(k.as_ptr(), v.as_ptr()) }
}

/// Takes over the remote audio clock: true for the first caller. While held,
/// remote audio advances only through [`pull_playout`].
pub fn claim_playout_clock() -> bool {
    // SAFETY: atomics only.
    unsafe { flux_claim_playout_clock() }
}

pub fn release_playout_clock() {
    // SAFETY: atomics only.
    unsafe { flux_release_playout_clock() }
}

/// Pulls 10 ms from every remote audio stream; their sinks have it when
/// this returns. False when nothing is playing.
pub fn pull_playout() -> bool {
    // SAFETY: calls into libwebrtc's audio transport under the synthetic
    // device's lock, as its own timer does.
    unsafe { flux_pull_playout() }
}
