// C ABI over webrtc::AudioProcessing from LiveKit's prebuilt libwebrtc.
//
// LiveKit's own wrapper (libwebrtc::native::apm) only exposes four on/off
// switches, keeps WebRTC's default pipeline.maximum_internal_processing_rate
// of 32000 (which band-limits everything to 16 kHz whenever the high-pass,
// AEC or noise suppressor is on) and round-trips audio through int16. This
// shim is compiled against the same headers and linked against the same
// libwebrtc.a, and exposes the full-band 48 kHz pipeline, the float API,
// the NS level, the AGC2 parameters and the echo statistics.
//
// No exceptions cross this boundary: allocation uses nothrow and WebRTC
// itself is built without exceptions.

#include <cstdint>
#include <new>

#include "api/audio/audio_processing.h"
#include "api/audio/audio_processing_statistics.h"
#include "api/audio/builtin_audio_processing_builder.h"
#include "api/environment/environment_factory.h"
#include "api/scoped_refptr.h"

extern "C" {

struct FluxApmSettings {
  int32_t sample_rate;
  int32_t full_band;          // 1: process at 48 kHz (3-band split), 0: 32 kHz
  int32_t high_pass;
  int32_t echo_cancellation;  // AEC3
  int32_t noise_suppression;
  int32_t ns_level;           // 0 low, 1 moderate, 2 high, 3 very high
  int32_t gain_control;       // AGC2 adaptive digital + limiter
  float agc_headroom_db;
  float agc_max_gain_db;
  float agc_initial_gain_db;
  float agc_max_gain_change_db_per_second;
  float agc_max_output_noise_level_dbfs;
};

struct FluxApmStats {
  int32_t has_erl;
  double erl_db;
  int32_t has_erle;
  double erle_db;
  int32_t has_delay_ms;
  int32_t delay_ms;
  int32_t has_residual_echo_likelihood;
  double residual_echo_likelihood;
  int32_t has_divergent_filter_fraction;
  double divergent_filter_fraction;
};

struct FluxApm {
  webrtc::scoped_refptr<webrtc::AudioProcessing> apm;
  webrtc::StreamConfig stream;
};

FluxApm* flux_apm_new(const FluxApmSettings* s) {
  if (s == nullptr || s->sample_rate <= 0) return nullptr;
  webrtc::scoped_refptr<webrtc::AudioProcessing> apm =
      webrtc::BuiltinAudioProcessingBuilder().Build(webrtc::CreateEnvironment());
  if (!apm) return nullptr;

  webrtc::AudioProcessing::Config c;
  c.pipeline.maximum_internal_processing_rate = s->full_band ? 48000 : 32000;
  c.pipeline.multi_channel_capture = false;
  c.pipeline.multi_channel_render = false;
  c.high_pass_filter.enabled = s->high_pass != 0;
  c.high_pass_filter.apply_in_full_band = true;
  c.echo_canceller.enabled = s->echo_cancellation != 0;
  // AEC3 forces the high-pass on unless told otherwise; let the caller decide.
  c.echo_canceller.enforce_high_pass_filtering = s->high_pass != 0;
  c.noise_suppression.enabled = s->noise_suppression != 0;
  int level = s->ns_level < 0 ? 0 : (s->ns_level > 3 ? 3 : s->ns_level);
  c.noise_suppression.level =
      static_cast<webrtc::AudioProcessing::Config::NoiseSuppression::Level>(level);
  c.gain_controller2.enabled = s->gain_control != 0;
  c.gain_controller2.adaptive_digital.enabled = s->gain_control != 0;
  c.gain_controller2.adaptive_digital.headroom_db = s->agc_headroom_db;
  c.gain_controller2.adaptive_digital.max_gain_db = s->agc_max_gain_db;
  c.gain_controller2.adaptive_digital.initial_gain_db = s->agc_initial_gain_db;
  c.gain_controller2.adaptive_digital.max_gain_change_db_per_second =
      s->agc_max_gain_change_db_per_second;
  c.gain_controller2.adaptive_digital.max_output_noise_level_dbfs =
      s->agc_max_output_noise_level_dbfs;
  apm->ApplyConfig(c);
  apm->Initialize();

  FluxApm* h = new (std::nothrow) FluxApm{apm, webrtc::StreamConfig(s->sample_rate, 1)};
  return h;
}

void flux_apm_free(FluxApm* h) { delete h; }

// One 10 ms mono frame of floats in [-1, 1], processed in place.
int32_t flux_apm_process_capture(FluxApm* h, float* frame) {
  if (h == nullptr || frame == nullptr) return -1;
  float* channels[1] = {frame};
  return h->apm->ProcessStream(channels, h->stream, h->stream, channels);
}

// One 10 ms mono frame of the far-end signal (left untouched).
int32_t flux_apm_analyze_render(FluxApm* h, const float* frame) {
  if (h == nullptr || frame == nullptr) return -1;
  const float* channels[1] = {frame};
  return h->apm->AnalyzeReverseStream(channels, h->stream);
}

int32_t flux_apm_set_stream_delay_ms(FluxApm* h, int32_t delay_ms) {
  if (h == nullptr) return -1;
  return h->apm->set_stream_delay_ms(delay_ms);
}

void flux_apm_stats(FluxApm* h, FluxApmStats* out) {
  if (h == nullptr || out == nullptr) return;
  webrtc::AudioProcessingStats st = h->apm->GetStatistics();
  *out = FluxApmStats{};
  if (st.echo_return_loss) {
    out->has_erl = 1;
    out->erl_db = *st.echo_return_loss;
  }
  if (st.echo_return_loss_enhancement) {
    out->has_erle = 1;
    out->erle_db = *st.echo_return_loss_enhancement;
  }
  if (st.delay_ms) {
    out->has_delay_ms = 1;
    out->delay_ms = *st.delay_ms;
  }
  if (st.residual_echo_likelihood) {
    out->has_residual_echo_likelihood = 1;
    out->residual_echo_likelihood = *st.residual_echo_likelihood;
  }
  if (st.divergent_filter_fraction) {
    out->has_divergent_filter_fraction = 1;
    out->divergent_filter_fraction = *st.divergent_filter_fraction;
  }
}

}  // extern "C"
