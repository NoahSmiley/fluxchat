//! WebRTC Audio Processing Module (AEC3, AGC2, high-pass, classic noise
//! suppression) from the prebuilt libwebrtc that LiveKit's Rust SDK links.
//!
//! LiveKit's own binding (`libwebrtc::native::apm`) was evaluated first: it
//! only exposes four on/off switches, converts audio to `i16`, and keeps
//! WebRTC's default internal processing rate of 32 kHz, so with the
//! high-pass, AEC or NS enabled everything above 16 kHz is removed (measured:
//! -7 dB at 12-16 kHz, -78 dB above 16 kHz). That would throw away exactly
//! what full-band 48 kHz noise models add. `csrc/flux_apm.cc` instead calls
//! `webrtc::AudioProcessing` directly from the same library: 48 kHz
//! three-band processing, float I/O, selectable NS level, AGC2 parameters
//! and AEC statistics.
//!
//! The engine runs separate instances for separate jobs so the neural noise
//! suppressor sits between echo cancellation and gain control, which is
//! where WebRTC itself places noise suppression:
//!
//! ```text
//! capture -> [APM: HPF + AEC3] -> [noise model] -> [APM: AGC2] -> limiter
//! render  -> [APM: AEC3 render analysis]
//! ```

use std::ffi::c_int;
use std::ptr::NonNull;

use crate::frame::{Frame, SAMPLE_RATE};

// Keep webrtc-sys linked: it carries libwebrtc.a and the system frameworks.
use webrtc_sys as _;

#[repr(C)]
struct FfiSettings {
    sample_rate: i32,
    full_band: i32,
    high_pass: i32,
    echo_cancellation: i32,
    noise_suppression: i32,
    ns_level: i32,
    gain_control: i32,
    agc_headroom_db: f32,
    agc_max_gain_db: f32,
    agc_initial_gain_db: f32,
    agc_max_gain_change_db_per_second: f32,
    agc_max_output_noise_level_dbfs: f32,
}

#[repr(C)]
#[derive(Default)]
struct FfiStats {
    has_erl: i32,
    erl_db: f64,
    has_erle: i32,
    erle_db: f64,
    has_delay_ms: i32,
    delay_ms: i32,
    has_residual_echo_likelihood: i32,
    residual_echo_likelihood: f64,
    has_divergent_filter_fraction: i32,
    divergent_filter_fraction: f64,
}

#[repr(C)]
struct FfiApm {
    _private: [u8; 0],
}

extern "C" {
    fn flux_apm_new(settings: *const FfiSettings) -> *mut FfiApm;
    fn flux_apm_free(apm: *mut FfiApm);
    fn flux_apm_process_capture(apm: *mut FfiApm, frame: *mut f32) -> i32;
    fn flux_apm_analyze_render(apm: *mut FfiApm, frame: *const f32) -> i32;
    fn flux_apm_set_stream_delay_ms(apm: *mut FfiApm, delay_ms: c_int) -> i32;
    fn flux_apm_stats(apm: *mut FfiApm, out: *mut FfiStats);
}

/// WebRTC noise suppression aggressiveness.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum NsLevel {
    Low,
    #[default]
    Moderate,
    High,
    VeryHigh,
}

/// AGC2 adaptive digital controller parameters (WebRTC defaults).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AgcConfig {
    pub headroom_db: f32,
    pub max_gain_db: f32,
    pub initial_gain_db: f32,
    pub max_gain_change_db_per_second: f32,
    pub max_output_noise_level_dbfs: f32,
}

impl Default for AgcConfig {
    fn default() -> Self {
        Self {
            headroom_db: 5.0,
            max_gain_db: 50.0,
            initial_gain_db: 15.0,
            max_gain_change_db_per_second: 6.0,
            max_output_noise_level_dbfs: -50.0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ApmConfig {
    pub echo_cancellation: bool,
    pub gain_control: bool,
    pub high_pass: bool,
    pub noise_suppression: bool,
    pub ns_level: NsLevel,
    /// Process at 48 kHz (three bands) instead of WebRTC's default 32 kHz.
    pub full_band: bool,
    pub agc: AgcConfig,
}

impl Default for ApmConfig {
    fn default() -> Self {
        Self {
            echo_cancellation: false,
            gain_control: false,
            high_pass: false,
            noise_suppression: false,
            ns_level: NsLevel::Moderate,
            full_band: true,
            agc: AgcConfig::default(),
        }
    }
}

/// Echo canceller statistics (what WebRTC reports in `getStats`).
#[derive(Clone, Copy, Debug, Default)]
pub struct EchoStats {
    pub echo_return_loss_db: Option<f64>,
    pub echo_return_loss_enhancement_db: Option<f64>,
    pub delay_ms: Option<i32>,
    pub residual_echo_likelihood: Option<f64>,
    pub divergent_filter_fraction: Option<f64>,
}

pub struct Apm {
    ptr: NonNull<FfiApm>,
    config: ApmConfig,
    stream_delay_ms: i32,
    errors: u64,
}

// SAFETY: webrtc::AudioProcessing is internally synchronized and may be used
// from any thread; this handle is only accessed through `&mut self`.
unsafe impl Send for Apm {}

impl Apm {
    pub fn new(config: ApmConfig) -> Self {
        let settings = FfiSettings {
            sample_rate: SAMPLE_RATE as i32,
            full_band: config.full_band as i32,
            high_pass: config.high_pass as i32,
            echo_cancellation: config.echo_cancellation as i32,
            noise_suppression: config.noise_suppression as i32,
            ns_level: config.ns_level as i32,
            gain_control: config.gain_control as i32,
            agc_headroom_db: config.agc.headroom_db,
            agc_max_gain_db: config.agc.max_gain_db,
            agc_initial_gain_db: config.agc.initial_gain_db,
            agc_max_gain_change_db_per_second: config.agc.max_gain_change_db_per_second,
            agc_max_output_noise_level_dbfs: config.agc.max_output_noise_level_dbfs,
        };
        let ptr = NonNull::new(unsafe { flux_apm_new(&settings) })
            .expect("webrtc::AudioProcessing allocation failed");
        Self {
            ptr,
            config,
            stream_delay_ms: 0,
            errors: 0,
        }
    }

    pub fn config(&self) -> ApmConfig {
        self.config
    }

    /// Delay hint for AEC3 between a render frame being analyzed and its
    /// echo reaching the capture side (output + input device latency). AEC3
    /// estimates the delay itself; the hint only speeds up convergence.
    pub fn set_stream_delay_ms(&mut self, ms: i32) {
        self.stream_delay_ms = ms.max(0);
    }

    /// Processes one capture frame in place (float, full precision). On an
    /// APM error the frame keeps whatever the APM left and the error is
    /// counted; WebRTC only fails on invalid stream configuration.
    pub fn process_capture(&mut self, frame: &mut Frame) {
        unsafe {
            if self.config.echo_cancellation {
                flux_apm_set_stream_delay_ms(self.ptr.as_ptr(), self.stream_delay_ms);
            }
            if flux_apm_process_capture(self.ptr.as_ptr(), frame.as_mut_ptr()) != 0 {
                self.errors += 1;
            }
        }
    }

    /// Feeds one far-end (playback) frame to the echo canceller.
    pub fn process_render(&mut self, frame: &Frame) {
        if unsafe { flux_apm_analyze_render(self.ptr.as_ptr(), frame.as_ptr()) } != 0 {
            self.errors += 1;
        }
    }

    pub fn echo_stats(&mut self) -> EchoStats {
        let mut s = FfiStats::default();
        unsafe { flux_apm_stats(self.ptr.as_ptr(), &mut s) };
        EchoStats {
            echo_return_loss_db: (s.has_erl != 0).then_some(s.erl_db),
            echo_return_loss_enhancement_db: (s.has_erle != 0).then_some(s.erle_db),
            delay_ms: (s.has_delay_ms != 0).then_some(s.delay_ms),
            residual_echo_likelihood: (s.has_residual_echo_likelihood != 0)
                .then_some(s.residual_echo_likelihood),
            divergent_filter_fraction: (s.has_divergent_filter_fraction != 0)
                .then_some(s.divergent_filter_fraction),
        }
    }

    pub fn error_count(&self) -> u64 {
        self.errors
    }
}

impl Drop for Apm {
    fn drop(&mut self) {
        unsafe { flux_apm_free(self.ptr.as_ptr()) }
    }
}
