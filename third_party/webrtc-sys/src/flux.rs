//! Flux additions to webrtc-sys (see `include/livekit/flux.h`): the Opus FEC
//! floor, NetEq's resume rule, remote audio pulled on the device clock, and
//! a network simulator for tests. Plain C ABI, no cxx.

/// Opus packets produced by this process's encoders, classified.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct OpusStats {
    pub packets: u64,
    pub bytes: u64,
    /// SILK-only or hybrid packets: the modes that can carry in-band FEC.
    pub silk_packets: u64,
    /// Packets whose SILK header has the LBRR (FEC) flag set.
    pub lbrr_packets: u64,
    /// SILK/hybrid packets with voice activity (LBRR is coded for the
    /// previous frame when it was voiced).
    pub voiced_packets: u64,
    pub celt_packets: u64,
    pub loss_floor: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct NetStats {
    pub rtp_in: u64,
    pub rtp_dropped: u64,
    pub rtp_out: u64,
    pub rtp_out_dropped: u64,
    pub rtp_delayed: u64,
    /// Highest DSCP value the stack set on a UDP socket (-1: never).
    pub max_dscp: i32,
    /// What the OS socket reported for it afterwards (-1: unknown).
    pub socket_tos: i32,
    pub installed: u32,
}

/// Packet loss models for [`net_sim_configure`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum LossModel {
    None,
    /// Each packet lost with this probability.
    Random(f32),
    /// Gilbert-Elliott: good to bad with `p`, bad to good with `r`, every
    /// packet lost while bad (mean burst 1 / r packets, loss p / (p + r)).
    GilbertElliott {
        p: f32,
        r: f32,
    },
}

extern "C" {
    fn flux_set_opus_loss_floor(fraction: f32);
    fn flux_opus_stats(out: *mut OpusStats);
    fn flux_set_neteq_resume_percent(percent: u32);
    fn flux_set_neteq_delay_config(config: *const std::ffi::c_char);
    fn flux_neteq_postponed() -> u64;
    fn flux_claim_playout_clock() -> bool;
    fn flux_release_playout_clock();
    fn flux_pull_playout() -> bool;
    fn flux_net_sim_configure(
        loss_model: u32,
        p: f32,
        r: f32,
        delay_prob: f32,
        delay_min_ms: u32,
        delay_max_ms: u32,
        seed: u64,
    );
    fn flux_net_stats(out: *mut NetStats);
    fn flux_net_sim_uplink_loss(p: f32);
    fn flux_set_offer_opus_nack(enabled: bool);
    fn flux_set_field_trial(key: *const std::ffi::c_char, value: *const std::ffi::c_char);
    fn flux_set_video_start_bitrate(kbps: u32);
}

/// The start bitrate (kbps) for video senders negotiated from now on (0: libwebrtc's own),
/// put on the video codecs of the remote answer, so the bandwidth estimator starts there
/// instead of at 300 kbps whatever the codec. Set it around one publication only: a start
/// in a later renegotiation would restart a converged estimator.
pub fn set_video_start_bitrate(kbps: u32) {
    // SAFETY: stores an atomic.
    unsafe { flux_set_video_start_bitrate(kbps) }
}

/// Sets field trial `key` to `value` (libwebrtc's format; empty clears it) for peer
/// connections and video streams created from now on, ahead of the factory's own trials.
pub fn set_field_trial(key: &str, value: &str) {
    let k = std::ffi::CString::new(key.replace('\0', "")).unwrap_or_default();
    let v = std::ffi::CString::new(value.replace('\0', "")).unwrap_or_default();
    // SAFETY: both strings are copied before this returns.
    unsafe { flux_set_field_trial(k.as_ptr(), v.as_ptr()) }
}

/// Whether this process's offers carry NACK for Opus (the default; libwebrtc
/// alone offers none, so the server could not ask the microphone to resend).
pub fn set_offer_opus_nack(enabled: bool) {
    // SAFETY: stores an atomic.
    unsafe { flux_set_offer_opus_nack(enabled) }
}

/// Random loss of outgoing RTP (simulator only, see [`net_sim_configure`]).
pub fn net_sim_uplink_loss(p: f32) {
    // SAFETY: stores an atomic.
    unsafe { flux_net_sim_uplink_loss(p) }
}

/// Loss rate Opus encoders plan for at least (0 turns the floor off).
pub fn set_opus_loss_floor(fraction: f32) {
    // SAFETY: stores an atomic.
    unsafe { flux_set_opus_loss_floor(fraction) }
}

pub fn opus_stats() -> OpusStats {
    let mut out = OpusStats::default();
    // SAFETY: fills the struct it is given.
    unsafe { flux_opus_stats(&mut out) };
    out
}

/// Share of its target delay NetEq's buffer must hold before it decodes
/// again after a concealment (50: libwebrtc's own rule).
pub fn set_neteq_resume_percent(percent: u32) {
    // SAFETY: stores an atomic.
    unsafe { flux_set_neteq_resume_percent(percent) }
}

/// NetEq's delay manager settings for streams created afterwards, in the
/// format of libwebrtc's `WebRTC-Audio-NetEqDelayManagerConfig` field trial
/// (for example `use_reorder_optimizer:false`); empty keeps libwebrtc's.
pub fn set_neteq_delay_config(config: &str) {
    let c = std::ffi::CString::new(config.replace('\0', "")).unwrap_or_default();
    // SAFETY: the string is copied before this returns.
    unsafe { flux_set_neteq_delay_config(c.as_ptr()) }
}

/// Decisions where NetEq kept concealing because of that rule.
pub fn neteq_postponed() -> u64 {
    // SAFETY: loads an atomic.
    unsafe { flux_neteq_postponed() }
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

/// Configures the network simulator, which only exists when the process was
/// started with `FLUX_NET_SIM=1` (tests): loss and late delivery of
/// incoming RTP.
pub fn net_sim_configure(loss: LossModel, delay_prob: f32, delay_ms: (u32, u32), seed: u64) {
    let (model, p, r) = match loss {
        LossModel::None => (0, 0.0, 0.0),
        LossModel::Random(p) => (1, p, 0.0),
        LossModel::GilbertElliott { p, r } => (2, p, r),
    };
    // SAFETY: stores atomics.
    unsafe { flux_net_sim_configure(model, p, r, delay_prob, delay_ms.0, delay_ms.1, seed) }
}

pub fn net_stats() -> NetStats {
    let mut out = NetStats::default();
    // SAFETY: fills the struct it is given.
    unsafe { flux_net_stats(&mut out) };
    out
}
