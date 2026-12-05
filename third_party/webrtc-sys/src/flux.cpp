/*
 * Flux additions to the webrtc-sys glue. See include/livekit/flux.h.
 *
 * Written for Flux; not part of LiveKit's webrtc-sys. Licensed like the rest
 * of this crate (Apache-2.0).
 */

#include "livekit/flux.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <deque>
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
#include "api/environment/environment_factory.h"
#include "api/field_trials_view.h"
#include "api/neteq/default_neteq_controller_factory.h"
#include "api/neteq/neteq.h"
#include "api/neteq/neteq_controller.h"
#include "api/neteq/neteq_controller_factory.h"
#include "api/task_queue/pending_task_safety_flag.h"
#include "api/units/time_delta.h"
#include "api/units/timestamp.h"
#include "pc/rtp_media_utils.h"
#include "livekit/synthetic_audio_device.h"
#include "media/base/codec.h"
#include "media/base/media_constants.h"
#include "pc/session_description.h"
// libwebrtc's public NetEq API offers a custom controller only through
// CustomNetEqFactory, which this prebuilt library does not contain; the
// implementation class it would build is exported, so it is built directly.
#include "modules/audio_coding/neteq/neteq_impl.h"
#include "rtc_base/async_socket.h"
#include "rtc_base/socket.h"
#include "rtc_base/thread.h"

// (std::max)(...) is parenthesized below so that windows.h's max macro cannot
// expand there.

namespace {

using Clock = std::chrono::steady_clock;

// ---------------------------------------------------------------------------
// Opus FEC floor

std::atomic<float> g_loss_floor{0.30f};

std::atomic<uint64_t> g_opus_packets{0};
std::atomic<uint64_t> g_opus_bytes{0};
std::atomic<uint64_t> g_opus_silk{0};
std::atomic<uint64_t> g_opus_lbrr{0};
std::atomic<uint64_t> g_opus_voiced{0};
std::atomic<uint64_t> g_opus_celt{0};

// The range decoder of RFC 6716 section 4.1, just enough of it to read the
// first SILK header bits of a packet.
class RangeDecoder {
 public:
  RangeDecoder(const uint8_t* data, size_t len) : data_(data), len_(len) {
    rem_ = Next();
    rng_ = 128;
    val_ = 127 - (rem_ >> 1);
    Normalize();
  }

  // One symbol with probability 1 / 2^logp of being 1.
  bool BitLogp(unsigned logp) {
    uint32_t s = rng_ >> logp;
    bool one = val_ < s;
    if (one) {
      rng_ = s;
    } else {
      val_ -= s;
      rng_ -= s;
    }
    Normalize();
    return one;
  }

 private:
  int Next() { return pos_ < len_ ? data_[pos_++] : 0; }

  void Normalize() {
    while (rng_ <= (1u << 23)) {
      rng_ <<= 8;
      int sym = rem_;
      rem_ = Next();
      sym = ((sym << 8) | rem_) >> 1;
      val_ = ((val_ << 8) + (255 & ~static_cast<uint32_t>(sym))) & 0x7FFFFFFFu;
    }
  }

  const uint8_t* data_;
  size_t len_;
  size_t pos_ = 0;
  int rem_ = 0;
  uint32_t rng_ = 0;
  uint32_t val_ = 0;
};

// Classifies one Opus packet (RFC 6716 sections 3.1 and 4.2.3): SILK and
// hybrid frames start with one VAD bit per 20 ms of SILK frame and then the
// LBRR (in-band FEC) flag.
void CountOpusPacket(const uint8_t* data, size_t len) {
  if (len < 2) {
    return;  // DTX or empty
  }
  g_opus_packets.fetch_add(1, std::memory_order_relaxed);
  g_opus_bytes.fetch_add(len, std::memory_order_relaxed);
  const uint8_t toc = data[0];
  const int config = toc >> 3;
  if (config >= 16) {
    g_opus_celt.fetch_add(1, std::memory_order_relaxed);
    return;
  }
  g_opus_silk.fetch_add(1, std::memory_order_relaxed);
  if ((toc & 3) != 0) {
    return;  // several frames: not what libwebrtc produces
  }
  // SILK frame sizes per config (10, 20, 40, 60 ms); hybrid is 10 or 20.
  int frame_ms;
  if (config < 12) {
    static const int kSilkMs[4] = {10, 20, 40, 60};
    frame_ms = kSilkMs[config & 3];
  } else {
    frame_ms = (config & 1) ? 20 : 10;
  }
  const int silk_frames = (std::max)(1, frame_ms / 20);
  RangeDecoder dec(data + 1, len - 1);
  bool voiced = false;
  for (int i = 0; i < silk_frames; ++i) {
    voiced |= dec.BitLogp(1);  // VAD flag
  }
  if (voiced) {
    g_opus_voiced.fetch_add(1, std::memory_order_relaxed);
  }
  if (dec.BitLogp(1)) {
    g_opus_lbrr.fetch_add(1, std::memory_order_relaxed);
  }
}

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
    const size_t before = encoded->size();
    EncodedInfo info = inner_->Encode(rtp_timestamp, audio, encoded);
    if (encoded->size() > before) {
      CountOpusPacket(encoded->data() + before, encoded->size() - before);
    }
    return info;
  }

 private:
  static float Floor(float fraction) {
    return (std::max)(fraction, g_loss_floor.load(std::memory_order_relaxed));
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
// NetEq: resume after a concealment only at the full target delay

std::atomic<uint32_t> g_resume_percent{100};
std::atomic<uint64_t> g_postponed{0};

// NetEq's delay manager settings, in the format of libwebrtc's
// WebRTC-Audio-NetEqDelayManagerConfig field trial ("" leaves them alone).
std::mutex g_delay_mu;
std::string g_delay_config;

constexpr char kDelayManagerTrial[] = "WebRTC-Audio-NetEqDelayManagerConfig";

// The factory's field trials with the delay manager's entry replaced.
class DelayManagerTrials : public webrtc::FieldTrialsView {
 public:
  DelayManagerTrials(const webrtc::Environment& base, std::string value)
      : base_(base), value_(std::move(value)) {}

  std::string Lookup(absl::string_view key) const override {
    if (key == kDelayManagerTrial) {
      return value_;
    }
    return base_.field_trials().Lookup(key);
  }

  std::unique_ptr<webrtc::FieldTrialsView> CreateCopy() const override {
    return std::make_unique<DelayManagerTrials>(base_, value_);
  }

 private:
  webrtc::Environment base_;  // keeps the factory's own trials alive
  std::string value_;
};

// Simulcast of the pre-encoded stream (flux.h).
std::mutex g_simulcast_mu;
FluxSimulcastRates g_simulcast_rates{};
std::atomic<uint32_t> g_simulcast_keyframes{0};

uint32_t ReadLe32(const uint8_t* p) {
  return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) |
         (static_cast<uint32_t>(p[3]) << 24);
}

// Whether video codec preferences get RTX (flux_set_video_rtx).
std::atomic<bool> g_video_rtx{true};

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

webrtc::Environment WithDelayConfig(const webrtc::Environment& env) {
  std::string value;
  {
    std::lock_guard<std::mutex> lock(g_delay_mu);
    value = g_delay_config;
  }
  if (value.empty()) {
    return env;
  }
  webrtc::EnvironmentFactory factory(env);
  factory.Set(std::make_unique<DelayManagerTrials>(env, std::move(value)));
  return factory.Create();
}

class ResumeAtTargetController : public webrtc::NetEqController {
 public:
  ResumeAtTargetController(const webrtc::Environment& env,
                           const webrtc::NetEqController::Config& config,
                           const webrtc::NetEqControllerFactory& inner)
      : env_(WithDelayConfig(env)), inner_(inner.Create(env_, config)) {}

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
      g_postponed.fetch_add(1, std::memory_order_relaxed);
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
  // required to reach `percent` of the target instead of half of it. With
  // the buffer back at the full target, the next late packet does not run
  // it dry again at once.
  bool KeepConcealing(const NetEqStatus& status) const {
    using Mode = webrtc::NetEq::Mode;
    const uint32_t percent = g_resume_percent.load(std::memory_order_relaxed);
    if (percent <= 50) {
      return false;  // libwebrtc's own rule already applied
    }
    if (status.last_mode != Mode::kExpand &&
        status.last_mode != Mode::kCodecPlc) {
      return false;
    }
    if (status.expand_mutefactor >= 16384 / 2 ||
        status.packet_buffer_info.dtx_or_cng) {
      return false;
    }
    const size_t required = static_cast<size_t>(inner_->TargetLevelMs()) *
                            static_cast<size_t>(fs_khz_) * percent / 100;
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

// ---------------------------------------------------------------------------
// Network simulator (tests)

std::atomic<uint32_t> g_loss_model{0};
std::atomic<float> g_loss_p{0.0f};
std::atomic<float> g_loss_r{0.0f};
std::atomic<float> g_delay_prob{0.0f};
std::atomic<uint32_t> g_delay_min_ms{0};
std::atomic<uint32_t> g_delay_max_ms{0};
std::atomic<uint64_t> g_seed{0x9e3779b97f4a7c15ull};

// Bottleneck links (flux_net_sim_rate).
std::atomic<uint32_t> g_up_kbps{0};
std::atomic<uint32_t> g_down_kbps{0};
std::atomic<uint32_t> g_queue_ms{200};
std::atomic<uint64_t> g_up_queue_dropped{0};
std::atomic<uint64_t> g_down_queue_dropped{0};
// When each link is free again (network thread only).
Clock::time_point g_up_free{};
Clock::time_point g_down_free{};

// Schedules `bytes` on a link at `kbps` from `now`: when it has left, or
// nothing when the queue is full (tail drop).
std::optional<Clock::time_point> Schedule(Clock::time_point& free_at,
                                          Clock::time_point now,
                                          size_t bytes,
                                          uint32_t kbps) {
  const auto start = (std::max)(now, free_at);
  const auto done =
      start + std::chrono::microseconds(bytes * 8 * 1000 / (std::max)(1u, kbps));
  if (done - now >
      std::chrono::milliseconds(g_queue_ms.load(std::memory_order_relaxed))) {
    return std::nullopt;
  }
  free_at = done;
  return done;
}

std::atomic<uint32_t> g_up_model{1};
std::atomic<float> g_up_loss{0.0f};
std::atomic<float> g_up_r{0.0f};

std::atomic<uint64_t> g_rtp_in{0};
std::atomic<uint64_t> g_rtp_dropped{0};
std::atomic<uint64_t> g_rtp_out{0};
std::atomic<uint64_t> g_rtp_out_dropped{0};
std::atomic<uint64_t> g_rtp_delayed{0};
std::atomic<int32_t> g_max_dscp{-1};
std::atomic<bool> g_offer_opus_nack{true};
std::atomic<int32_t> g_socket_tos{-1};
std::atomic<bool> g_sim_installed{false};

// State shared by every simulated socket (they all run on the network
// thread): the random sequence and the Gilbert-Elliott channel state.
struct SimState {
  uint64_t rng = 0;
  uint64_t seed_seen = 0;
  bool bad = false;
};
SimState g_sim;

double Uniform() {
  uint64_t seed = g_seed.load(std::memory_order_relaxed);
  if (seed != g_sim.seed_seen) {
    g_sim.seed_seen = seed;
    g_sim.rng = seed | 1;
    g_sim.bad = false;
  }
  // xorshift64*
  g_sim.rng ^= g_sim.rng >> 12;
  g_sim.rng ^= g_sim.rng << 25;
  g_sim.rng ^= g_sim.rng >> 27;
  return static_cast<double>((g_sim.rng * 0x2545F4914F6CDD1Dull) >> 11) /
         static_cast<double>(1ull << 53);
}

bool IsRtp(const uint8_t* data, size_t len) {
  if (len < 12 || (data[0] & 0xC0) != 0x80) {
    return false;
  }
  // RTCP packet types 192-223 share the first byte's layout.
  return !(data[1] >= 192 && data[1] <= 223);
}

// Gilbert-Elliott: move between the states, lose while bad.
bool GilbertElliott(bool& bad, float p, float r) {
  const double u = Uniform();
  if (bad) {
    if (u < r) {
      bad = false;
    }
  } else if (u < p) {
    bad = true;
  }
  return bad;
}

// The uplink's channel state (network thread only, like g_sim).
bool g_up_bad = false;

bool LoseUp() {
  const float p = g_up_loss.load(std::memory_order_relaxed);
  switch (g_up_model.load(std::memory_order_relaxed)) {
    case 1:
      return p > 0.0f && Uniform() < p;
    case 2:
      return GilbertElliott(g_up_bad, p,
                            g_up_r.load(std::memory_order_relaxed));
    default:
      return false;
  }
}

bool Lose() {
  switch (g_loss_model.load(std::memory_order_relaxed)) {
    case 1:
      return Uniform() < g_loss_p.load(std::memory_order_relaxed);
    case 2:
      return GilbertElliott(g_sim.bad,
                            g_loss_p.load(std::memory_order_relaxed),
                            g_loss_r.load(std::memory_order_relaxed));
    default:
      return false;
  }
}

class SimulatedSocket : public webrtc::AsyncSocketAdapter {
 public:
  explicit SimulatedSocket(webrtc::Socket* socket)
      : webrtc::AsyncSocketAdapter(socket) {}

  int RecvFrom(ReceiveBuffer& buffer) override {
    const Clock::time_point now = Clock::now();
    if (!held_.empty() && held_.front().release <= now) {
      Held packet = std::move(held_.front());
      held_.pop_front();
      buffer.payload.SetData(packet.data.data(), packet.data.size());
      buffer.source_address = packet.from;
      buffer.ecn = packet.ecn;
      if (packet.arrival) {
        buffer.arrival_time = *packet.arrival + packet.delay;
      }
      // The inner socket was not read, so its read notifications stay
      // off until it is: ask for another read, which gets the next held
      // packet or reads the socket.
      PostRead(webrtc::TimeDelta::Zero());
      return static_cast<int>(packet.data.size());
    }
    if (!held_.empty()) {
      // Make sure the next held packet is read when due, whatever woke us.
      PostRead(webrtc::TimeDelta::Micros(
          std::chrono::duration_cast<std::chrono::microseconds>(
              held_.front().release - now)
              .count() +
          50));
    }
    int n = GetSocket()->RecvFrom(buffer);
    if (n <= 0 || !IsRtp(buffer.payload.data(), buffer.payload.size())) {
      return n;
    }
    g_rtp_in.fetch_add(1, std::memory_order_relaxed);
    if (Lose()) {
      g_rtp_dropped.fetch_add(1, std::memory_order_relaxed);
      SetError(EWOULDBLOCK);
      return -1;
    }
    if (const uint32_t kbps = g_down_kbps.load(std::memory_order_relaxed)) {
      const auto at = Schedule(g_down_free, now, static_cast<size_t>(n), kbps);
      if (!at) {
        g_down_queue_dropped.fetch_add(1, std::memory_order_relaxed);
        SetError(EWOULDBLOCK);
        return -1;
      }
      if (*at > now + std::chrono::microseconds(100) || !held_.empty()) {
        // Behind the bottleneck: delivered once it has crossed the link.
        Held packet;
        packet.data.assign(buffer.payload.data(),
                           buffer.payload.data() + buffer.payload.size());
        packet.from = buffer.source_address;
        packet.ecn = buffer.ecn;
        packet.arrival = buffer.arrival_time;
        const auto wait = *at - now;
        packet.delay = webrtc::TimeDelta::Micros(
            std::chrono::duration_cast<std::chrono::microseconds>(wait)
                .count());
        packet.release = (std::max)(*at, held_.empty() ? *at
                                                       : held_.back().release);
        held_.push_back(std::move(packet));
        PostRead(webrtc::TimeDelta::Micros(
            std::chrono::duration_cast<std::chrono::microseconds>(
                held_.front().release - now)
                .count() +
            50));
        SetError(EWOULDBLOCK);
        return -1;
      }
    }
    if (now >= holdback_until_ &&
        Uniform() < g_delay_prob.load(std::memory_order_relaxed)) {
      const uint32_t lo = g_delay_min_ms.load(std::memory_order_relaxed);
      const uint32_t hi =
          (std::max)(lo, g_delay_max_ms.load(std::memory_order_relaxed));
      const uint32_t ms =
          lo + static_cast<uint32_t>(Uniform() * (hi - lo + 1)) % (hi - lo + 1);
      holdback_until_ = now + std::chrono::milliseconds(ms);
    }
    if (now < holdback_until_) {
      // Held back, and everything behind it with it.
      g_rtp_delayed.fetch_add(1, std::memory_order_relaxed);
      const auto wait = holdback_until_ - now;
      Held packet;
      packet.data.assign(buffer.payload.data(),
                         buffer.payload.data() + buffer.payload.size());
      packet.from = buffer.source_address;
      packet.ecn = buffer.ecn;
      packet.arrival = buffer.arrival_time;
      packet.delay = webrtc::TimeDelta::Micros(
          std::chrono::duration_cast<std::chrono::microseconds>(wait).count());
      packet.release = holdback_until_;
      held_.push_back(std::move(packet));
      PostRead(webrtc::TimeDelta::Micros(
          std::chrono::duration_cast<std::chrono::microseconds>(wait).count() +
          100));
      SetError(EWOULDBLOCK);
      return -1;
    }
    return n;
  }

  int SendTo(const void* pv,
             size_t cb,
             const webrtc::SocketAddress& addr) override {
    if (IsRtp(static_cast<const uint8_t*>(pv), cb)) {
      g_rtp_out.fetch_add(1, std::memory_order_relaxed);
      if (LoseUp()) {
        // Lost on the way out: the sender believes it went.
        g_rtp_out_dropped.fetch_add(1, std::memory_order_relaxed);
        return static_cast<int>(cb);
      }
    }
    if (const uint32_t kbps = g_up_kbps.load(std::memory_order_relaxed)) {
      const Clock::time_point now = Clock::now();
      const auto at = Schedule(g_up_free, now, cb, kbps);
      if (!at) {
        g_up_queue_dropped.fetch_add(1, std::memory_order_relaxed);
        return static_cast<int>(cb);
      }
      webrtc::Thread* thread = webrtc::Thread::Current();
      if (*at > now + std::chrono::microseconds(100) && thread != nullptr) {
        // Leaves once the link has carried everything before it.
        std::vector<uint8_t> data(static_cast<const uint8_t*>(pv),
                                  static_cast<const uint8_t*>(pv) + cb);
        thread->PostDelayedHighPrecisionTask(
            webrtc::SafeTask(safety_.flag(),
                             [this, data = std::move(data), addr] {
                               webrtc::AsyncSocketAdapter::SendTo(
                                   data.data(), data.size(), addr);
                             }),
            webrtc::TimeDelta::Micros(
                std::chrono::duration_cast<std::chrono::microseconds>(*at -
                                                                      now)
                    .count()));
        return static_cast<int>(cb);
      }
    }
    return webrtc::AsyncSocketAdapter::SendTo(pv, cb, addr);
  }

  int SetOption(Option opt, int value) override {
    int result = webrtc::AsyncSocketAdapter::SetOption(opt, value);
    if (opt == OPT_DSCP) {
      // Several channels share the process (send and receive, audio and
      // data); the highest marking asked for is the audio sender's.
      if (value > g_max_dscp.load(std::memory_order_relaxed)) {
        g_max_dscp.store(value, std::memory_order_relaxed);
        int tos = -1;
        if (GetSocket()->GetOption(OPT_DSCP, &tos) == 0) {
          g_socket_tos.store(tos, std::memory_order_relaxed);
        }
      }
    }
    return result;
  }

 private:
  void PostRead(webrtc::TimeDelta delay) {
    if (webrtc::Thread* thread = webrtc::Thread::Current()) {
      thread->PostDelayedTask(
          webrtc::SafeTask(safety_.flag(), [this] { NotifyReadEvent(this); }),
          delay);
    }
  }

  struct Held {
    std::vector<uint8_t> data;
    webrtc::SocketAddress from;
    webrtc::EcnMarking ecn = webrtc::EcnMarking::kNotEct;
    std::optional<webrtc::Timestamp> arrival;
    webrtc::TimeDelta delay = webrtc::TimeDelta::Zero();
    Clock::time_point release;
  };

  std::deque<Held> held_;
  Clock::time_point holdback_until_{};
  webrtc::ScopedTaskSafety safety_;
};

class SimulatedSocketFactory : public webrtc::SocketFactory {
 public:
  explicit SimulatedSocketFactory(webrtc::SocketFactory* inner)
      : inner_(inner) {}

  webrtc::Socket* CreateSocket(int family, int type) override {
    webrtc::Socket* socket = inner_->CreateSocket(family, type);
    if (socket == nullptr || type != SOCK_DGRAM) {
      return socket;
    }
    return new SimulatedSocket(socket);
  }

 private:
  webrtc::SocketFactory* inner_;
};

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

webrtc::SocketFactory* SocketFactoryFor(webrtc::SocketFactory* inner) {
  const char* sim = std::getenv("FLUX_NET_SIM");
  if (sim == nullptr || sim[0] == '\0' || sim[0] == '0') {
    return inner;
  }
  g_sim_installed.store(true);
  // One wrapper per socket server, kept for the life of the process: the
  // network thread that uses it can outlive the PeerConnectionFactory, and a
  // later runtime gets a new socket server (a wrapper holds only the
  // pointer, so a server reborn at the same address is wrapped correctly).
  static std::mutex mu;
  static std::map<webrtc::SocketFactory*, SimulatedSocketFactory*> wrappers;
  std::lock_guard<std::mutex> lock(mu);
  SimulatedSocketFactory*& wrapper = wrappers[inner];
  if (wrapper == nullptr) {
    wrapper = new SimulatedSocketFactory(inner);
  }
  return wrapper;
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
  if (!g_video_rtx.load() || codecs.empty()) {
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
      desc->description() == nullptr || !g_offer_opus_nack.load()) {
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

void flux_set_opus_loss_floor(float fraction) {
  g_loss_floor.store(std::clamp(fraction, 0.0f, 1.0f));
}

void flux_opus_stats(FluxOpusStats* out) {
  out->packets = g_opus_packets.load();
  out->bytes = g_opus_bytes.load();
  out->silk_packets = g_opus_silk.load();
  out->lbrr_packets = g_opus_lbrr.load();
  out->voiced_packets = g_opus_voiced.load();
  out->celt_packets = g_opus_celt.load();
  out->loss_floor = g_loss_floor.load();
}

void flux_set_neteq_delay_config(const char* config) {
  std::lock_guard<std::mutex> lock(g_delay_mu);
  g_delay_config = config != nullptr ? config : "";
}

void flux_set_neteq_resume_percent(uint32_t percent) {
  g_resume_percent.store(std::clamp<uint32_t>(percent, 0, 200));
}

uint64_t flux_neteq_postponed() {
  return g_postponed.load();
}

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

void flux_net_sim_configure(uint32_t loss_model,
                            float p,
                            float r,
                            float delay_prob,
                            uint32_t delay_min_ms,
                            uint32_t delay_max_ms,
                            uint64_t seed) {
  g_loss_model.store(loss_model);
  g_loss_p.store(p);
  g_loss_r.store(r);
  g_delay_prob.store(delay_prob);
  g_delay_min_ms.store(delay_min_ms);
  g_delay_max_ms.store(delay_max_ms);
  g_seed.store(seed == 0 ? 1 : seed);
}

void flux_net_stats(FluxNetStats* out) {
  out->rtp_in = g_rtp_in.load();
  out->rtp_dropped = g_rtp_dropped.load();
  out->rtp_out = g_rtp_out.load();
  out->rtp_out_dropped = g_rtp_out_dropped.load();
  out->rtp_delayed = g_rtp_delayed.load();
  out->max_dscp = g_max_dscp.load();
  out->socket_tos = g_socket_tos.load();
  out->installed = g_sim_installed.load() ? 1 : 0;
  out->up_queue_dropped = g_up_queue_dropped.load();
  out->down_queue_dropped = g_down_queue_dropped.load();
}

void flux_set_offer_opus_nack(bool enabled) {
  g_offer_opus_nack.store(enabled);
}

void flux_net_sim_uplink_loss(float p) {
  flux_net_sim_uplink(1, p, 0.0f);
}

void flux_net_sim_rate(uint32_t up_kbps, uint32_t down_kbps, uint32_t queue_ms) {
  g_up_kbps.store(up_kbps);
  g_down_kbps.store(down_kbps);
  g_queue_ms.store((std::max)(1u, queue_ms));
}

void flux_net_sim_uplink(uint32_t loss_model, float p, float r) {
  g_up_loss.store(std::clamp(p, 0.0f, 1.0f));
  g_up_r.store(std::clamp(r, 0.0f, 1.0f));
  g_up_model.store(loss_model);
}

void flux_simulcast_rates(FluxSimulcastRates* out) {
  std::lock_guard<std::mutex> lock(g_simulcast_mu);
  *out = g_simulcast_rates;
}

uint32_t flux_take_simulcast_keyframes() {
  return g_simulcast_keyframes.exchange(0);
}

void flux_set_video_rtx(bool enabled) {
  g_video_rtx.store(enabled);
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
