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
};

// FEC floor (0 disables it; libwebrtc caps what reaches Opus at 0.2).
void flux_set_opus_loss_floor(float fraction);
void flux_opus_stats(FluxOpusStats* out);

// Sets (or, with an empty value, clears) field trial `key` for peer
// connections and streams created from now on, in libwebrtc's value format
// (e.g. key "WebRTC-ProbingScreenshareBwe", value "2.5,300,80,40,-60,3").
void flux_set_field_trial(const char* key, const char* value);

// The start bitrate (kbps) for video senders negotiated from now on (0: leave
// libwebrtc's). See ApplyVideoStartBitrate.
void flux_set_video_start_bitrate(uint32_t kbps);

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

// Whether offers carry NACK for Opus (on by default).
void flux_set_offer_opus_nack(bool enabled);

}  // extern "C"
