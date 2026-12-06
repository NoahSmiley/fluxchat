//! Flux additions to webrtc-sys (see `include/livekit/flux.h`): remote audio
//! pulled on the device clock, field trials set at run time, and the
//! pre-encoded stream's bitrates, keyframes and simulcast layers. The Opus FEC
//! floor, NetEq's resume rule, DSCP and Opus NACK need no calls. Plain C ABI,
//! no cxx.

extern "C" {
    fn flux_claim_playout_clock() -> bool;
    fn flux_release_playout_clock();
    fn flux_pull_playout() -> bool;
    fn flux_set_field_trial(key: *const std::ffi::c_char, value: *const std::ffi::c_char);
    fn flux_set_video_start_bitrate(kbps: u32);
    fn flux_set_video_max_bitrate(kbps: u32);
    fn flux_take_urgent_keyframes() -> u32;
    fn flux_primed_state() -> u32;
    fn flux_simulcast_rates(out: *mut SimulcastRates);
    fn flux_take_simulcast_keyframes() -> u32;
}

/// The pass-through encoder's latest per-layer allocation for a simulcast pre-encoded stream.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct SimulcastRates {
    /// Bumps with every allocation (0: none yet).
    pub generation: u32,
    pub count: u32,
    /// Bits/s per layer, smallest first; 0 for a paused layer.
    pub bps: [u32; 4],
    pub fps: f64,
}

/// The latest per-layer allocation (see [`SimulcastRates`]).
pub fn simulcast_rates() -> SimulcastRates {
    let mut out = SimulcastRates::default();
    // SAFETY: fills the struct it is given.
    unsafe { flux_simulcast_rates(&mut out) };
    out
}

/// Layers viewers asked keyframes for since the last call, one bit per layer index.
pub fn take_simulcast_keyframes() -> u32 {
    // SAFETY: an atomic exchange.
    unsafe { flux_take_simulcast_keyframes() }
}

/// Packs the layers of one capture into the single payload the source takes
/// (`include/livekit/flux.h`, `ParseLayers`): `(index, keyframe, width, height, bytes)`,
/// smallest first.
pub fn pack_layers(layers: &[(u8, bool, u32, u32, &[u8])], out: &mut Vec<u8>) {
    out.clear();
    out.extend_from_slice(b"FLXLAYR1");
    out.push(layers.len() as u8);
    for (index, key, w, h, data) in layers {
        out.push(*index);
        out.push(*key as u8);
        out.extend_from_slice(&[0, 0]);
        out.extend_from_slice(&w.to_le_bytes());
        out.extend_from_slice(&h.to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    }
    for (_, _, _, _, data) in layers {
        out.extend_from_slice(data);
    }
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

/// Keyframes the pass-through encoder needs at once because its reference chain broke: bit 0
/// for a single-layer stream, bit `1 + i` for simulcast layer `i`.
pub fn take_urgent_keyframes() -> u32 {
    // SAFETY: an atomic exchange.
    unsafe { flux_take_urgent_keyframes() }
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
