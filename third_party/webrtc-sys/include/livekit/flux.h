/*
 * Flux additions to the webrtc-sys glue (not part of LiveKit's crate).
 *
 * Voice behaviours the prebuilt libwebrtc can be told about only from the
 * code that builds its PeerConnectionFactory:
 *
 *  - Opus in-band FEC from the first packet: Opus encoders come out of the
 *    audio encoder factory wrapped so that the loss rate they plan for never
 *    falls under a floor of 30 %, whatever the receiver reports.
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
#include "api/video/encoded_image.h"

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

// A video sender's codec preferences with RTX added. LiveKit's SDK offers
// only the codec it settled on, and preferences without "rtx" negotiate no
// RTX: retransmissions then go out on the media SSRC and, worse, so does the
// pacer's padding, whose losses nothing can repair (the receiver then holds
// every later frame until a keyframe, three seconds by default). Returns
// false when nothing changed.
bool AddVideoRtx(std::vector<webrtc::RtpCodecCapability>& codecs);

// The pass-through's reference chain broke (a frame WebRTC dropped before it,
// or the first frames before it took over): the stream needs a keyframe now,
// not after any spacing between keyframes.
void RequestUrgentKeyframe();
// The pass-through took an empty access unit, with a rate above zero when
// `sending`. A pre-encoded sender's first encoder is a real one (frames reaching
// it are dropped) until its encoder selector moves it onto the pass-through,
// which happens once WebRTC has a rate for the stream and takes effect with the
// next frame; frames reaching an encoder without a rate are dropped too. So the
// capture side hands in empty access units ("priming": nothing is sent for
// them, and the pass-through forwards its rate with each) until one reaches the
// pass-through with a rate, and only then its first keyframe.
void NotePrimed(bool sending);

// Simulcast for the pre-encoded stream (docs/STREAMING.md, "Layers"): the
// capture side encodes a lower layer of each picture too, and hands it in with
// the top layer's access unit (flux_set_lower_layer, then the frame itself on
// the same thread). The pass-through, told of the simulcast streams by
// WebRTC, sends each on its own stream, and reports per stream what the
// capture side needs: keyframes asked for and each stream's bitrate.
struct LowerLayer {
  webrtc::scoped_refptr<webrtc::EncodedImageBuffer> payload;
  bool keyframe = false;
  int width = 0;
  int height = 0;
};
// The lower layer set on this thread for its next frame, if any (taken).
std::optional<LowerLayer> TakeLowerLayer();
// The layers, by role: the stream carrying each frame's own payload and the
// one carrying its lower layer (whatever their order among the streams).
constexpr int kLowerLayer = 0;
constexpr int kTopLayer = 1;
// Layer `layer` needs a keyframe; `urgent` when its reference chain broke (no
// spacing between keyframes then).
void RequestLayerKeyframe(int layer, bool urgent);
// The streams the pass-through was set up with, and each layer's bitrate.
void NoteLayers(int count);
void NoteLayerRate(int layer, uint32_t bps);

}  // namespace flux
}  // namespace livekit_ffi

extern "C" {

// Sets (or, with an empty value, clears) field trial `key` for peer
// connections and streams created from now on, in libwebrtc's value format
// (e.g. key "WebRTC-ProbingScreenshareBwe", value "2.5,300,80,40,-60,3").
void flux_set_field_trial(const char* key, const char* value);

// The start bitrate (kbps) for video senders negotiated from now on (0: leave
// libwebrtc's). See ApplyVideoStartBitrate.
void flux_set_video_start_bitrate(uint32_t kbps);
// The max bitrate (kbps) for video senders (0: libwebrtc's): put on the video
// codecs of every remote answer while set (x-google-max-bitrate). Without one
// libwebrtc caps every bandwidth probe at 5 Mbps, and a probe's result
// replaces the estimate: a stream that starts at 18 Mbps falls to about 5
// within a second and climbs back only slowly.
void flux_set_video_max_bitrate(uint32_t kbps);
// Whether the pass-through needed a keyframe at once (RequestUrgentKeyframe)
// since the last call.
bool flux_take_urgent_keyframe();
// Empty access units the pass-through took so far (NotePrimed), shifted left by
// one, with bit 0 set when it had a rate above zero for the latest.
uint32_t flux_primed_state();

// The lower simulcast layer's access unit for the frame this thread hands in
// next (copied). See TakeLowerLayer.
void flux_set_lower_layer(const uint8_t* data,
                          size_t len,
                          bool keyframe,
                          uint32_t width,
                          uint32_t height);
// Whether layer `layer` (kLowerLayer, kTopLayer) needed a keyframe since the
// last call: bit 0 asked for, bit 1 urgent (its chain broke).
uint32_t flux_take_layer_keyframe(uint32_t layer);
// The simulcast streams the pass-through sends (0 before it is set up, 1 for
// one layer), and layer `layer`'s bitrate in bits a second.
uint32_t flux_layer_count();
uint32_t flux_layer_rate_bps(uint32_t layer);

// Claims the remote audio clock for one caller: true for the first claim,
// false while another holds it. While claimed, remote audio advances only
// through flux_pull_playout.
bool flux_claim_playout_clock();
void flux_release_playout_clock();
// Pulls 10 ms from every remote stream; their sinks receive it before this
// returns. False when no stream is playing.
bool flux_pull_playout();

}  // extern "C"
