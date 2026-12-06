/*
 * Flux additions to the webrtc-sys glue. See include/livekit/flux.h.
 *
 * Written for Flux; not part of LiveKit's webrtc-sys. Licensed like the rest
 * of this crate (Apache-2.0).
 */

#include "livekit/flux.h"

#include <algorithm>
#include <atomic>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <span>
#include <string>
#include <utility>
#include <vector>

#include "absl/strings/match.h"
#include "api/audio_codecs/audio_encoder.h"
#include "api/environment/environment.h"
#include "api/field_trials_view.h"
#include "api/neteq/default_neteq_controller_factory.h"
#include "api/neteq/neteq.h"
#include "api/neteq/neteq_controller.h"
#include "api/neteq/neteq_controller_factory.h"
#include "api/units/time_delta.h"
#include "pc/rtp_media_utils.h"
#include "livekit/synthetic_audio_device.h"
#include "media/base/codec.h"
#include "media/base/media_constants.h"
#include "pc/session_description.h"
// libwebrtc's public NetEq API offers a custom controller only through
// CustomNetEqFactory, which this prebuilt library does not contain; the
// implementation class it would build is exported, so it is built directly.
#include "modules/audio_coding/neteq/neteq_impl.h"

// (std::max)(...) is parenthesized below so that windows.h's max macro cannot
// expand there.

namespace {

// ---------------------------------------------------------------------------
// Opus FEC floor

// Loss rate Opus encoders plan for at least.
constexpr float kLossFloor = 0.30f;

// An Opus encoder that plans for at least the floor's packet loss, so it
// spends part of its bits on LBRR (the previous frame at low rate) from the
// first packet instead of waiting for the receiver to report loss.
class LossFloorEncoder : public webrtc::AudioEncoder {
 public:
  explicit LossFloorEncoder(std::unique_ptr<webrtc::AudioEncoder> inner)
      : inner_(std::move(inner)) {
    inner_->OnReceivedUplinkPacketLossFraction(Floor(0.0f));
  }

  int SampleRateHz() const override { return inner_->SampleRateHz(); }
  size_t NumChannels() const override { return inner_->NumChannels(); }
  int RtpTimestampRateHz() const override {
    return inner_->RtpTimestampRateHz();
  }
  size_t Num10MsFramesInNextPacket() const override {
    return inner_->Num10MsFramesInNextPacket();
  }
  size_t Max10MsFramesInAPacket() const override {
    return inner_->Max10MsFramesInAPacket();
  }
  int GetTargetBitrate() const override { return inner_->GetTargetBitrate(); }
  void Reset() override { inner_->Reset(); }
  bool SetFec(bool enable) override { return inner_->SetFec(enable); }
  bool SetDtx(bool enable) override { return inner_->SetDtx(enable); }
  bool GetDtx() const override { return inner_->GetDtx(); }
  bool SetApplication(Application application) override {
    return inner_->SetApplication(application);
  }
  void SetMaxPlaybackRate(int frequency_hz) override {
    inner_->SetMaxPlaybackRate(frequency_hz);
  }
  void SetTargetBitrate(int target_bps) override {
    inner_->SetTargetBitrate(target_bps);
  }
  bool EnableAudioNetworkAdaptor(absl::string_view config) override {
    return inner_->EnableAudioNetworkAdaptor(config);
  }
  void DisableAudioNetworkAdaptor() override {
    inner_->DisableAudioNetworkAdaptor();
  }
  void OnReceivedUplinkPacketLossFraction(float fraction) override {
    inner_->OnReceivedUplinkPacketLossFraction(Floor(fraction));
  }
  void OnReceivedUplinkRecoverablePacketLossFraction(float fraction) override {
    inner_->OnReceivedUplinkRecoverablePacketLossFraction(fraction);
  }
  void OnReceivedTargetAudioBitrate(int target_bps) override {
    inner_->OnReceivedTargetAudioBitrate(target_bps);
  }
  void OnReceivedUplinkBandwidth(int target_audio_bitrate_bps,
                                 std::optional<int64_t> bwe_period_ms) override {
    inner_->OnReceivedUplinkBandwidth(target_audio_bitrate_bps, bwe_period_ms);
  }
  void OnReceivedUplinkAllocation(webrtc::BitrateAllocationUpdate update) override {
    inner_->OnReceivedUplinkAllocation(update);
  }
  void OnReceivedRtt(int rtt_ms) override { inner_->OnReceivedRtt(rtt_ms); }
  void OnReceivedOverhead(size_t overhead_bytes_per_packet) override {
    inner_->OnReceivedOverhead(overhead_bytes_per_packet);
  }
  void SetReceiverFrameLengthRange(int min_frame_length_ms,
                                   int max_frame_length_ms) override {
    inner_->SetReceiverFrameLengthRange(min_frame_length_ms,
                                        max_frame_length_ms);
  }
  webrtc::ANAStats GetANAStats() const override { return inner_->GetANAStats(); }
  std::optional<std::pair<webrtc::TimeDelta, webrtc::TimeDelta>>
  GetFrameLengthRange() const override {
    return inner_->GetFrameLengthRange();
  }
  std::optional<std::pair<webrtc::DataRate, webrtc::DataRate>>
  GetBitrateRange() const override {
    return inner_->GetBitrateRange();
  }

 protected:
  EncodedInfo EncodeImpl(uint32_t rtp_timestamp,
                         std::span<const int16_t> audio,
                         webrtc::Buffer* encoded) override {
    return inner_->Encode(rtp_timestamp, audio, encoded);
  }

 private:
  static float Floor(float fraction) {
    return (std::max)(fraction, kLossFloor);
  }

  std::unique_ptr<webrtc::AudioEncoder> inner_;
};

class FecFloorEncoderFactory : public webrtc::AudioEncoderFactory {
 public:
  explicit FecFloorEncoderFactory(
      webrtc::scoped_refptr<webrtc::AudioEncoderFactory> inner)
      : inner_(std::move(inner)) {}

  std::vector<webrtc::AudioCodecSpec> GetSupportedEncoders() override {
    return inner_->GetSupportedEncoders();
  }
  std::optional<webrtc::AudioCodecInfo> QueryAudioEncoder(
      const webrtc::SdpAudioFormat& format) override {
    return inner_->QueryAudioEncoder(format);
  }
  std::unique_ptr<webrtc::AudioEncoder> Create(const webrtc::Environment& env,
                                               const webrtc::SdpAudioFormat& format,
                                               Options options) override {
    auto encoder = inner_->Create(env, format, options);
    if (encoder && absl::EqualsIgnoreCase(format.name, "opus")) {
      return std::make_unique<LossFloorEncoder>(std::move(encoder));
    }
    return encoder;
  }

 private:
  webrtc::scoped_refptr<webrtc::AudioEncoderFactory> inner_;
};

// ---------------------------------------------------------------------------
// Simulcast of the pre-encoded stream (flux.h).
std::mutex g_simulcast_mu;
FluxSimulcastRates g_simulcast_rates{};
std::atomic<uint32_t> g_simulcast_keyframes{0};

uint32_t ReadLe32(const uint8_t* p) {
  return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) |
         (static_cast<uint32_t>(p[3]) << 24);
}

// Start and max bitrate for video senders, kbps (flux_set_video_start_bitrate,
// flux_set_video_max_bitrate).
std::atomic<uint32_t> g_video_start_kbps{0};
std::atomic<uint32_t> g_video_max_kbps{0};

// Keyframes the pass-through needs at once (its reference chain broke): bit 0
// for a single-layer stream, bit 1 + i for simulcast layer i.
std::atomic<uint32_t> g_urgent_keyframes{0};

// Empty access units the pass-through took and whether it had a rate for the
// latest (NotePrimed): count << 1 | sending.
std::atomic<uint32_t> g_primed_state{0};

// Field trials set from Rust at run time (flux_set_field_trial).
std::mutex g_trials_mu;
std::map<std::string, std::string, std::less<>> g_trials;

class FluxFieldTrials final : public webrtc::FieldTrialsView {
 public:
  explicit FluxFieldTrials(std::unique_ptr<webrtc::FieldTrialsView> base)
      : base_(std::move(base)) {}

  std::string Lookup(absl::string_view key) const override {
    {
      std::lock_guard<std::mutex> lock(g_trials_mu);
      auto it = g_trials.find(key);
      if (it != g_trials.end()) {
        return it->second;
      }
    }
    return base_ ? base_->Lookup(key) : std::string();
  }

  std::unique_ptr<webrtc::FieldTrialsView> CreateCopy() const override {
    return std::make_unique<FluxFieldTrials>(base_ ? base_->CreateCopy()
                                                   : nullptr);
  }

 private:
  std::unique_ptr<webrtc::FieldTrialsView> base_;
};

// ---------------------------------------------------------------------------
// NetEq: resume after a concealment only at the full target delay

class ResumeAtTargetController : public webrtc::NetEqController {
 public:
  ResumeAtTargetController(const webrtc::Environment& env,
                           const webrtc::NetEqController::Config& config,
                           const webrtc::NetEqControllerFactory& inner)
      : env_(env), inner_(inner.Create(env_, config)) {}

  void Reset() override { inner_->Reset(); }
  void SoftReset() override { inner_->SoftReset(); }

  webrtc::NetEq::Operation GetDecision(const NetEqStatus& status,
                                       bool* reset_decoder) override {
    using Op = webrtc::NetEq::Operation;
    Op op = inner_->GetDecision(status, reset_decoder);
    // Not when libwebrtc resets the decoder after a very long expansion.
    if ((op == Op::kNormal || op == Op::kMerge) &&
        !(reset_decoder != nullptr && *reset_decoder) &&
        KeepConcealing(status)) {
      return Op::kExpand;  // libwebrtc picks codec PLC itself when it can
    }
    return op;
  }

  void RegisterEmptyPacket() override { inner_->RegisterEmptyPacket(); }
  void SetSampleRate(int fs_hz, size_t output_size_samples) override {
    fs_khz_ = (std::max)(1, fs_hz / 1000);
    inner_->SetSampleRate(fs_hz, output_size_samples);
  }
  bool SetMaximumDelay(int delay_ms) override {
    return inner_->SetMaximumDelay(delay_ms);
  }
  bool SetMinimumDelay(int delay_ms) override {
    return inner_->SetMinimumDelay(delay_ms);
  }
  bool SetBaseMinimumDelay(int delay_ms) override {
    return inner_->SetBaseMinimumDelay(delay_ms);
  }
  int GetBaseMinimumDelay() const override {
    return inner_->GetBaseMinimumDelay();
  }
  void ExpandDecision(webrtc::NetEq::Operation operation) override {
    inner_->ExpandDecision(operation);
  }
  void AddSampleMemory(int32_t value) override {
    inner_->AddSampleMemory(value);
  }
  int TargetLevelMs() const override { return inner_->TargetLevelMs(); }
  int UnlimitedTargetLevelMs() const override {
    return inner_->UnlimitedTargetLevelMs();
  }
  std::optional<int> PacketArrived(int fs_hz,
                                   bool should_update_stats,
                                   const PacketArrivedInfo& info) override {
    return inner_->PacketArrived(fs_hz, should_update_stats, info);
  }
  void NotifyMutedState() override { inner_->NotifyMutedState(); }
  bool PeakFound() const override { return inner_->PeakFound(); }
  int GetFilteredBufferLevel() const override {
    return inner_->GetFilteredBufferLevel();
  }
  void set_sample_memory(int32_t value) override {
    inner_->set_sample_memory(value);
  }
  size_t noise_fast_forward() const override {
    return inner_->noise_fast_forward();
  }
  size_t packet_length_samples() const override {
    return inner_->packet_length_samples();
  }
  void set_packet_length_samples(size_t value) override {
    inner_->set_packet_length_samples(value);
  }
  void set_prev_time_scale(bool value) override {
    inner_->set_prev_time_scale(value);
  }

 private:
  // The same test libwebrtc applies after an expansion that has faded far
  // enough to be heard (mute factor under one half, Q14), with the buffer
  // required to reach the whole target instead of half of it. With the
  // buffer back at the full target, the next late packet does not run it dry
  // again at once.
  bool KeepConcealing(const NetEqStatus& status) const {
    using Mode = webrtc::NetEq::Mode;
    if (status.last_mode != Mode::kExpand &&
        status.last_mode != Mode::kCodecPlc) {
      return false;
    }
    if (status.expand_mutefactor >= 16384 / 2 ||
        status.packet_buffer_info.dtx_or_cng) {
      return false;
    }
    const size_t required = static_cast<size_t>(inner_->TargetLevelMs()) *
                            static_cast<size_t>(fs_khz_);
    return status.packet_buffer_info.span_samples_wait_time < required;
  }

  // The environment the inner controller was built with (it may keep
  // references into it); declared first, so it outlives the controller.
  const webrtc::Environment env_;
  std::unique_ptr<webrtc::NetEqController> inner_;
  int fs_khz_ = 48;
};

class ResumeAtTargetControllerFactory : public webrtc::NetEqControllerFactory {
 public:
  std::unique_ptr<webrtc::NetEqController> Create(
      const webrtc::Environment& env,
      const webrtc::NetEqController::Config& config) const override {
    return std::make_unique<ResumeAtTargetController>(env, config, default_);
  }

 private:
  webrtc::DefaultNetEqControllerFactory default_;
};

class FluxNetEqFactory : public webrtc::NetEqFactory {
 public:
  std::unique_ptr<webrtc::NetEq> Create(
      const webrtc::Environment& env,
      const webrtc::NetEq::Config& config,
      webrtc::scoped_refptr<webrtc::AudioDecoderFactory> decoder_factory)
      const override {
    return std::make_unique<webrtc::NetEqImpl>(
        config, webrtc::NetEqImpl::Dependencies(env, config,
                                                std::move(decoder_factory),
                                                controller_factory_));
  }

 private:
  ResumeAtTargetControllerFactory controller_factory_;
};

// ---------------------------------------------------------------------------
// Remote audio pulled on the device clock

// The device, guarded so that it cannot be torn down (with its factory)
// during a pull from the playout thread. A pull takes this lock and then the
// device's; Init registers while holding the device's lock. That order
// cannot deadlock: a device is pulled only between its registration (the
// end of Init) and Terminate, which unregisters it without its lock held.
std::mutex g_synthetic_mu;
livekit_ffi::SyntheticAudioDevice* g_synthetic = nullptr;
std::atomic<bool> g_external{false};
std::atomic<bool> g_clock_claimed{false};

}  // namespace

namespace livekit_ffi {
namespace flux {

webrtc::scoped_refptr<webrtc::AudioEncoderFactory> WrapAudioEncoderFactory(
    webrtc::scoped_refptr<webrtc::AudioEncoderFactory> inner) {
  return webrtc::make_ref_counted<FecFloorEncoderFactory>(std::move(inner));
}

std::unique_ptr<webrtc::NetEqFactory> CreateNetEqFactory() {
  return std::make_unique<FluxNetEqFactory>();
}

void RaiseAudioPriority(std::vector<webrtc::RtpEncodingParameters>& encodings) {
  if (encodings.empty()) {
    encodings.emplace_back();
  }
  for (auto& e : encodings) {
    e.network_priority = (std::max)(e.network_priority, webrtc::Priority::kHigh);
  }
}

std::optional<std::vector<SimulcastLayerData>> ParseLayers(const uint8_t* data,
                                                           size_t size) {
  static constexpr char kMagic[8] = {'F', 'L', 'X', 'L', 'A', 'Y', 'R', '1'};
  if (data == nullptr || size < 9 || std::memcmp(data, kMagic, 8) != 0) {
    return std::nullopt;
  }
  const size_t count = data[8];
  if (count == 0 || count > 4 || size < 9 + count * 16) {
    return std::nullopt;
  }
  std::vector<SimulcastLayerData> layers;
  size_t offset = 9 + count * 16;
  for (size_t i = 0; i < count; ++i) {
    const uint8_t* h = data + 9 + i * 16;
    const uint32_t len = ReadLe32(h + 12);
    if (len == 0 || offset + len > size) {
      return std::nullopt;
    }
    layers.push_back(SimulcastLayerData{
        h[0], static_cast<int>(ReadLe32(h + 4)),
        static_cast<int>(ReadLe32(h + 8)), h[1] != 0, data + offset, len});
    offset += len;
  }
  return layers;
}

void SetSimulcastRates(const std::vector<uint32_t>& bps, double fps) {
  std::lock_guard<std::mutex> lock(g_simulcast_mu);
  g_simulcast_rates.generation++;
  g_simulcast_rates.count =
      static_cast<uint32_t>((std::min)(bps.size(), static_cast<size_t>(4)));
  for (uint32_t i = 0; i < 4; ++i) {
    g_simulcast_rates.bps[i] = i < g_simulcast_rates.count ? bps[i] : 0;
  }
  g_simulcast_rates.fps = fps;
}

void RequestSimulcastKeyframe(int index) {
  if (index >= 0 && index < 32) {
    g_simulcast_keyframes.fetch_or(1u << index);
  }
}

bool AddVideoRtx(std::vector<webrtc::RtpCodecCapability>& codecs) {
  if (codecs.empty()) {
    return false;
  }
  for (const auto& codec : codecs) {
    if (codec.kind != webrtc::MediaType::VIDEO ||
        absl::EqualsIgnoreCase(codec.name, webrtc::kRtxCodecName)) {
      return false;
    }
  }
  webrtc::RtpCodecCapability rtx;
  rtx.name = webrtc::kRtxCodecName;
  rtx.kind = webrtc::MediaType::VIDEO;
  rtx.clock_rate = 90000;
  codecs.push_back(rtx);
  return true;
}

void AddOpusNack(webrtc::SessionDescriptionInterface* desc) {
  if (desc == nullptr || desc->GetType() != webrtc::SdpType::kOffer ||
      desc->description() == nullptr) {
    return;
  }
  const webrtc::FeedbackParam nack(webrtc::kRtcpFbParamNack,
                                   webrtc::kParamValueEmpty);
  for (auto& content : desc->description()->contents()) {
    webrtc::MediaContentDescription* media = content.media_description();
    if (media == nullptr || media->type() != webrtc::MediaType::AUDIO) {
      continue;
    }
    std::vector<webrtc::Codec> codecs = media->codecs();
    bool changed = false;
    for (auto& codec : codecs) {
      if (absl::EqualsIgnoreCase(codec.name, webrtc::kOpusCodecName) &&
          !codec.HasFeedbackParam(nack)) {
        codec.AddFeedbackParam(nack);
        changed = true;
      }
    }
    if (changed) {
      media->set_codecs(codecs);
    }
  }
}

void RequestUrgentKeyframe(int layer) {
  g_urgent_keyframes.fetch_or(layer < 0 ? 1u : (2u << layer));
}

void NotePrimed(bool sending) {
  uint32_t old = g_primed_state.load();
  while (!g_primed_state.compare_exchange_weak(
      old, (((old >> 1) + 1) << 1) | (sending ? 1u : 0u))) {
  }
}

void ApplyVideoStartBitrate(webrtc::SessionDescriptionInterface* desc) {
  const uint32_t kbps = g_video_start_kbps.load();
  const uint32_t max_kbps = g_video_max_kbps.load();
  if ((kbps == 0 && max_kbps == 0) || desc == nullptr ||
      desc->description() == nullptr ||
      (desc->GetType() != webrtc::SdpType::kAnswer &&
       desc->GetType() != webrtc::SdpType::kPrAnswer)) {
    return;
  }
  for (auto& content : desc->description()->contents()) {
    webrtc::MediaContentDescription* media = content.media_description();
    // Every video section, not only those the remote side receives: in one
    // BUNDLE group a payload type must carry the same parameters in every
    // section, or libwebrtc reports a codec collision. The parameter only
    // matters where this side sends.
    if (media == nullptr || media->type() != webrtc::MediaType::VIDEO) {
      continue;
    }
    std::vector<webrtc::Codec> codecs = media->codecs();
    for (auto& codec : codecs) {
      if (codec.GetResiliencyType() != webrtc::Codec::ResiliencyType::kNone) {
        continue;
      }
      if (kbps != 0) {
        codec.SetParam(webrtc::kCodecParamStartBitrate,
                       static_cast<int>(kbps));
      }
      if (max_kbps != 0) {
        codec.SetParam(webrtc::kCodecParamMaxBitrate,
                       static_cast<int>(max_kbps));
      }
    }
    media->set_codecs(codecs);
  }
}

bool ExternalPlayout() {
  return g_external.load(std::memory_order_acquire);
}

void RegisterSyntheticDevice(SyntheticAudioDevice* device) {
  std::lock_guard<std::mutex> lock(g_synthetic_mu);
  g_synthetic = device;
}

void UnregisterSyntheticDevice(SyntheticAudioDevice* device) {
  std::lock_guard<std::mutex> lock(g_synthetic_mu);
  if (g_synthetic == device) {
    g_synthetic = nullptr;
  }
}

std::unique_ptr<webrtc::FieldTrialsView> WithFluxFieldTrials(
    std::unique_ptr<webrtc::FieldTrialsView> base) {
  return std::make_unique<FluxFieldTrials>(std::move(base));
}

}  // namespace flux
}  // namespace livekit_ffi

extern "C" {

bool flux_claim_playout_clock() {
  bool expected = false;
  if (!g_clock_claimed.compare_exchange_strong(expected, true)) {
    return false;
  }
  g_external.store(true, std::memory_order_release);
  return true;
}

void flux_release_playout_clock() {
  g_external.store(false, std::memory_order_release);
  g_clock_claimed.store(false);
}

bool flux_pull_playout() {
  // Uncontended except while a factory is being torn down.
  std::lock_guard<std::mutex> lock(g_synthetic_mu);
  return g_synthetic != nullptr && g_synthetic->PullPlayout();
}

void flux_simulcast_rates(FluxSimulcastRates* out) {
  std::lock_guard<std::mutex> lock(g_simulcast_mu);
  *out = g_simulcast_rates;
}

uint32_t flux_take_simulcast_keyframes() {
  return g_simulcast_keyframes.exchange(0);
}

void flux_set_video_start_bitrate(uint32_t kbps) {
  g_video_start_kbps.store(kbps);
}

void flux_set_video_max_bitrate(uint32_t kbps) {
  g_video_max_kbps.store(kbps);
}

uint32_t flux_take_urgent_keyframes() {
  return g_urgent_keyframes.exchange(0);
}

uint32_t flux_primed_state() {
  return g_primed_state.load();
}

void flux_set_field_trial(const char* key, const char* value) {
  if (key == nullptr) {
    return;
  }
  std::lock_guard<std::mutex> lock(g_trials_mu);
  if (value == nullptr || value[0] == '\0') {
    g_trials.erase(key);
  } else {
    g_trials[key] = value;
  }
}

}  // extern "C"
