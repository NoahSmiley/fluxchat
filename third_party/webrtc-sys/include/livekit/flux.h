/*
 * Flux additions to the webrtc-sys glue (not part of LiveKit's crate).
 *
 * Voice behaviours the prebuilt libwebrtc can be told about only from the
 * code that builds its PeerConnectionFactory:
 *
 *  - Opus in-band FEC from the first packet: Opus encoders come out of the
 *    audio encoder factory wrapped so that the loss rate they plan for never
 *    falls under a floor (30 % by default), whatever the receiver reports.
 *  - NetEq resumes after a concealment only once its buffer is back at the
 *    full target delay (libwebrtc's default waits for half of it).
 *  - Remote audio pulled on demand: the playout thread of the voice client
 *    pulls every NetEq once per 10 ms of device time instead of the
 *    synthetic audio device's own timer, so decoding runs on the output
 *    device's clock.
 *  - DSCP marking for media packets, with audio senders at high network
 *    priority (EF).
 *  - NACK offered for Opus, so the server can have the microphone's lost
 *    packets resent (the SDK adds it only in single peer connection mode).
 *  - A network simulator for tests (loss and late delivery of incoming RTP,
 *    loss of outgoing RTP), installed only when FLUX_NET_SIM is set in the
 *    environment.
 *
 * All of it is plain C so Rust declares it without cxx.
 */

#pragma once

#include <cstdint>

#include <optional>
#include <vector>

#include "api/audio_codecs/audio_encoder_factory.h"
#include "api/field_trials_view.h"
#include "api/jsep.h"
#include "api/neteq/neteq_factory.h"
#include "api/rtp_parameters.h"
#include "api/scoped_refptr.h"
#include "rtc_base/socket_factory.h"

namespace livekit_ffi {

class SyntheticAudioDevice;

namespace flux {

// The synthetic device that remote audio is pulled from.
void RegisterSyntheticDevice(SyntheticAudioDevice* device);
void UnregisterSyntheticDevice(SyntheticAudioDevice* device);

// Wraps the builtin audio encoder factory (see the file comment).
webrtc::scoped_refptr<webrtc::AudioEncoderFactory> WrapAudioEncoderFactory(
    webrtc::scoped_refptr<webrtc::AudioEncoderFactory> inner);

// NetEq instances with Flux's decision rules.
std::unique_ptr<webrtc::NetEqFactory> CreateNetEqFactory();

// The socket factory to hand the PeerConnectionFactory: `inner` itself, or
// the network simulator around it when FLUX_NET_SIM is set.
webrtc::SocketFactory* SocketFactoryFor(webrtc::SocketFactory* inner);

// Whether the playout thread pulls remote audio (the synthetic device's own
// timer then stays idle).
bool ExternalPlayout();

// Offers NACK for Opus. libwebrtc offers only transport-cc for audio, and
// the SDK adds NACK itself only in single peer connection mode, so the
// publisher's mic had no retransmission towards the server.
void AddOpusNack(webrtc::SessionDescriptionInterface* desc);

// Field trials Flux sets at run time (flux_set_field_trial), consulted before
// `base` (the factory's own trials). Every peer connection factory's
// environment goes through it, so a trial set before a peer connection or a
// video stream is created applies to it.
std::unique_ptr<webrtc::FieldTrialsView> WithFluxFieldTrials(
    std::unique_ptr<webrtc::FieldTrialsView> base);

// Puts the start bitrate set with flux_set_video_start_bitrate on the video
// codecs this side sends in a remote answer (as x-google-start-bitrate), so
// the bandwidth estimator starts there instead of at 300 kbps. libwebrtc
// takes the send codecs' parameters from the remote description, and the
// server's answer does not repeat the SDK's offer munging for every codec.
void ApplyVideoStartBitrate(webrtc::SessionDescriptionInterface* desc);

// Raises an audio sender's encodings to high network priority, which marks
// its packets DSCP EF (with RTCConfiguration::set_dscp) and lets the
// network queue voice first. The SDK leaves audio at low (DSCP 0).
void RaiseAudioPriority(std::vector<webrtc::RtpEncodingParameters>& encodings);

// A video sender's codec preferences with RTX added (unless turned off with
// flux_set_video_rtx). LiveKit's SDK offers only the codec it settled on, and
// preferences without "rtx" negotiate no RTX: retransmissions then go out on
// the media SSRC and, worse, so does the pacer's padding, whose losses
// nothing can repair (the receiver then holds every later frame until a
// keyframe, three seconds by default). Returns false when nothing changed.
bool AddVideoRtx(std::vector<webrtc::RtpCodecCapability>& codecs);

// Simulcast of the pre-encoded stream (one native stream per process).
//
// The capture side hands every layer of one capture to the source as a
// single payload, so WebRTC sees one frame per capture (frames handed in
// back to back would be dropped as stale): "FLXLAYR1", a layer count, then
// per layer its index, keyframe flag, width, height and length (16 bytes,
// little-endian), then the layers' bytes in the same order.
struct SimulcastLayerData {
  int index;
  int width;
  int height;
  bool keyframe;
  const uint8_t* data;
  size_t size;
};
// The layers of a container payload, or nothing when it is not one.
std::optional<std::vector<SimulcastLayerData>> ParseLayers(const uint8_t* data,
                                                           size_t size);
// The pass-through encoder's per-layer allocation (bits/s) and frame rate.
void SetSimulcastRates(const std::vector<uint32_t>& bps, double fps);
// A viewer of layer `index` asked for a keyframe.
void RequestSimulcastKeyframe(int index);
// The pass-through's reference chain broke (a frame WebRTC dropped before it,
// or the first frames before it took over): layer `layer` (-1: a single-layer
// stream) needs a keyframe now, not after any spacing between keyframes.
void RequestUrgentKeyframe(int layer);
// The pass-through took an empty access unit, with a rate above zero when
// `sending`. A pre-encoded sender's first encoder is a real one (frames reaching
// it are dropped) until its encoder selector moves it onto the pass-through,
// which happens once WebRTC has a rate for the stream and takes effect with the
// next frame; frames reaching an encoder without a rate are dropped too. So the
// capture side hands in empty access units ("priming": nothing is sent for
// them, and the pass-through forwards its rate with each) until one reaches the
// pass-through with a rate, and only then its first keyframe.
void NotePrimed(bool sending);

}  // namespace flux
}  // namespace livekit_ffi

extern "C" {

struct FluxOpusStats {
  uint64_t packets;       // non-empty Opus packets encoded
  uint64_t bytes;         // their payload bytes
  uint64_t silk_packets;  // SILK-only or hybrid packets (the modes with LBRR)
  uint64_t lbrr_packets;  // packets carrying in-band FEC (LBRR) data
  uint64_t voiced_packets;  // SILK/hybrid packets with voice activity
  uint64_t celt_packets;  // CELT-only packets (no FEC possible)
  float loss_floor;       // the floor in force
};

struct FluxNetStats {
  uint64_t rtp_in;       // incoming RTP packets seen
  uint64_t rtp_dropped;  // of which dropped by the simulator
  uint64_t rtp_out;      // outgoing RTP packets seen
  uint64_t rtp_out_dropped;  // of which dropped by the simulator
  uint64_t rtp_delayed;  // of which held back
  int32_t max_dscp;      // highest DSCP the stack asked for on a UDP socket (-1: never)
  int32_t socket_tos;    // what the OS socket reports for it afterwards (-1: unknown)
  uint32_t installed;    // 1 when the simulator is in the socket path
  uint64_t up_queue_dropped;    // outgoing packets dropped by the rate cap's queue
  uint64_t down_queue_dropped;  // incoming RTP dropped by the rate cap's queue
};

// FEC floor (0 disables it; libwebrtc caps what reaches Opus at 0.2).
void flux_set_opus_loss_floor(float fraction);
void flux_opus_stats(FluxOpusStats* out);

// Sets (or, with an empty value, clears) field trial `key` for peer
// connections and streams created from now on, in libwebrtc's value format
// (e.g. key "WebRTC-ProbingScreenshareBwe", value "2.5,300,80,40,-60,3").
void flux_set_field_trial(const char* key, const char* value);

struct FluxSimulcastRates {
  uint32_t generation;  // bumps with every allocation
  uint32_t count;       // layers in the allocation
  uint32_t bps[4];      // per layer, smallest first (0: paused)
  double fps;
};
// The latest per-layer allocation of the pre-encoded stream.
void flux_simulcast_rates(FluxSimulcastRates* out);
// Layers viewers asked keyframes for since the last call (bit per index).
uint32_t flux_take_simulcast_keyframes();

// Whether video senders' codec preferences get RTX (on by default; see
// AddVideoRtx).
void flux_set_video_rtx(bool enabled);

// The start bitrate (kbps) for video senders negotiated from now on (0: leave
// libwebrtc's). See ApplyVideoStartBitrate.
void flux_set_video_start_bitrate(uint32_t kbps);
// The max bitrate (kbps) for video senders (0: libwebrtc's): put on the video
// codecs of every remote answer while set (x-google-max-bitrate). Without one
// libwebrtc caps every bandwidth probe at 5 Mbps, and a probe's result
// replaces the estimate: a stream that starts at 18 Mbps falls to about 5
// within a second and climbs back only slowly.
void flux_set_video_max_bitrate(uint32_t kbps);
// Keyframes the pass-through needs at once (RequestUrgentKeyframe), as bits.
uint32_t flux_take_urgent_keyframes();
// Empty access units the pass-through took so far (NotePrimed), shifted left by
// one, with bit 0 set when it had a rate above zero for the latest.
uint32_t flux_primed_state();

// NetEq waits after a concealment until the buffer holds this percentage of
// its target delay before decoding again (50 = libwebrtc's own rule).
void flux_set_neteq_resume_percent(uint32_t percent);
// NetEq's delay manager settings for streams created afterwards, in the
// format of libwebrtc's WebRTC-Audio-NetEqDelayManagerConfig field trial
// (for example "use_reorder_optimizer:false"); "" keeps libwebrtc's.
void flux_set_neteq_delay_config(const char* config);
uint64_t flux_neteq_postponed();

// Claims the remote audio clock for one caller: true for the first claim,
// false while another holds it. While claimed, remote audio advances only
// through flux_pull_playout.
bool flux_claim_playout_clock();
void flux_release_playout_clock();
// Pulls 10 ms from every remote stream; their sinks receive it before this
// returns. False when no stream is playing.
bool flux_pull_playout();

// Network simulator (no effect unless installed through FLUX_NET_SIM).
// loss_model: 0 none, 1 random (p = loss rate), 2 Gilbert-Elliott (p = good
// to bad, r = bad to good, everything lost while bad). Late delivery: with
// probability delay_prob a packet and those after it are held back by a
// uniformly drawn delay_min_ms..delay_max_ms.
void flux_net_sim_configure(uint32_t loss_model,
                            float p,
                            float r,
                            float delay_prob,
                            uint32_t delay_min_ms,
                            uint32_t delay_max_ms,
                            uint64_t seed);
void flux_net_stats(FluxNetStats* out);
// Random loss of outgoing RTP (the uplink), next to the incoming model.
void flux_net_sim_uplink_loss(float p);
// Loss of outgoing RTP with the same models as flux_net_sim_configure (0
// none, 1 random with rate p, 2 Gilbert-Elliott with p good to bad and r bad
// to good).
void flux_net_sim_uplink(uint32_t loss_model, float p, float r);
// A bottleneck link (0 kbps: none): outgoing UDP (uplink) or incoming RTP
// (downlink) leaves at most at `kbps`, queued up to `queue_ms`, the rest
// dropped at the tail as a router would.
void flux_net_sim_rate(uint32_t up_kbps, uint32_t down_kbps, uint32_t queue_ms);

// Whether offers carry NACK for Opus (on by default).
void flux_set_offer_opus_nack(bool enabled);

}  // extern "C"
