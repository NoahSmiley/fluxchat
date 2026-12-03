//! Runs the engine on this computer's real devices for a while and prints
//! what the device and worker threads did: the mic test (microphone ->
//! engine -> playout -> speakers) at zero volume, so nothing is heard.
//!
//! ```text
//! FLUX_AUDIO_MODELS_DIR=<dir with dpdfnet/> cargo run -p flux-voice --example device_check -- [seconds]
//! ```
//!
//! A healthy run shows no device-short callbacks after the first second, a
//! lead of 2-3 ms, the engine well under 10 ms per frame and no input
//! overflows.

use std::sync::Arc;
use std::time::Duration;

use flux_voice::{ClientConfig, CpalBackend, PlayoutConfig, SettingsPatch, VoiceClient, VoiceSettings};

fn main() {
    let seconds: u64 = std::env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(20);
    let models_dir = std::env::var_os("FLUX_AUDIO_MODELS_DIR").map(Into::into);
    let mut client = VoiceClient::new(ClientConfig {
        backend: Arc::new(CpalBackend::new()),
        settings: VoiceSettings::default(),
        ns_options: flux_audio::ns::NsOptions {
            models_dir,
            ..Default::default()
        },
        playout: PlayoutConfig::default(),
        events: Arc::new(|_| {}),
    })
    .expect("voice client");
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    rt.block_on(client.configure(SettingsPatch {
        speaker_volume: Some(0.0),
        ..Default::default()
    }))
    .expect("settings");
    rt.block_on(client.set_mic_test(true)).expect("mic test");
    for t in 1..=seconds {
        std::thread::sleep(Duration::from_secs(1));
        let s = client.stats();
        let dev = &s.devices;
        if t == 1 {
            println!(
                "input {:?}, output {:?}",
                dev.input.as_ref().map(|f| (&f.device_name, f.sample_rate, f.buffer_frames)),
                dev.output.as_ref().map(|f| (&f.device_name, f.sample_rate, f.buffer_frames))
            );
        }
        println!(
            "{t:>3}s engine {:.2} ms (peak {:.2}) {} | playout lead {:.1} ms drift {} ppm \
             shortfalls {} (concealed {:.1} ms) device-short {} | in {:.1} ms out {:.1} ms aec {} ms overflows {}",
            s.process_ms,
            s.process_max_ms,
            s.model,
            s.playout_lead_ms,
            s.drift_ppm,
            s.playout_underruns,
            s.playout_concealed_ms,
            s.device_underruns,
            s.input_latency_ms,
            s.output_latency_ms,
            s.aec_delay_ms,
            s.input_overflows
        );
    }
    rt.block_on(client.set_mic_test(false)).expect("mic test off");
    client.shutdown();
}
