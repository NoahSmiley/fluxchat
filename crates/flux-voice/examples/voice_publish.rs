//! Publishes WAV clips through the native client (simulated microphone, the
//! full capture chain) into a LiveKit room for a while and saves exactly what
//! it sent. With `interop/browser-receive.mjs` it checks that livekit-client
//! receivers (the browser build, and by extension iOS) hear the native
//! client.
//!
//! ```text
//! cargo run --release -p flux-voice --example voice_publish -- \
//!     --url ws://127.0.0.1:7890 --room interop --seconds 20 \
//!     --clips <dir|wav> --out <dir>
//! ```
//! Prints `publishing` once it is in the room.
//!
//! With `--listen` it receives instead: it joins with a silent microphone,
//! waits for another participant's audio, records `--seconds` of what its
//! (simulated) speaker plays and saves it as `heard.wav` in `--out`, with
//! libwebrtc's receive statistics. With `browser-receive.mjs --publish` it
//! checks that the native client hears a livekit-client sender.

use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use flux_audio::wav;
use flux_voice::sim::{SimBackend, SimConfig};
use flux_voice::{ClientConfig, JoinRequest, PlayoutConfig, VoiceClient, VoiceSettings};
use livekit_api::access_token::{AccessToken, VideoGrants};

fn main() {
    if let Err(e) = run() {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let mut url = "ws://127.0.0.1:7890".to_string();
    let mut key = "fluxdevkey".to_string();
    let mut secret = "fluxdevsecret_that_is_at_least_32chars_long".to_string();
    let mut room = "interop".to_string();
    let mut seconds = 20.0f64;
    let mut clips: Vec<PathBuf> = Vec::new();
    let mut count = 2usize;
    let mut out: Option<PathBuf> = None;
    let mut listen = false;
    let mut it = std::env::args().skip(1);
    while let Some(flag) = it.next() {
        let mut val = || it.next().ok_or(format!("{flag} needs a value"));
        match flag.as_str() {
            "--url" => url = val()?,
            "--key" => key = val()?,
            "--secret" => secret = val()?,
            "--room" => room = val()?,
            "--seconds" => seconds = val()?.parse().map_err(|e| format!("{e}"))?,
            "--clips" => clips.push(val()?.into()),
            "--count" => count = val()?.parse().map_err(|e| format!("{e}"))?,
            "--out" => out = Some(val()?.into()),
            "--listen" => listen = true,
            other => return Err(format!("unknown argument {other}")),
        }
    }
    if listen {
        return run_listener(&url, &key, &secret, &room, seconds, out);
    }
    let mut files = Vec::new();
    for p in &clips {
        if p.is_dir() {
            let mut v: Vec<PathBuf> = std::fs::read_dir(p)
                .map_err(|e| e.to_string())?
                .filter_map(|e| e.ok().map(|e| e.path()))
                .filter(|p| p.extension().is_some_and(|x| x == "wav"))
                .collect();
            v.sort();
            files.extend(v.into_iter().take(count));
        } else {
            files.push(p.clone());
        }
    }
    let mut signal = Vec::new();
    for f in &files {
        signal.extend(wav::read_mono_48k(f).map_err(|e| format!("{}: {e}", f.display()))?);
        signal.extend(std::iter::repeat_n(0.0f32, 24_000));
    }
    if signal.is_empty() {
        return Err("no clips (--clips <dir|wav>)".into());
    }
    let total = (seconds * 48_000.0) as usize;
    // Silence after the clips, never a loop: alignment must be unambiguous.
    let looped: Vec<f32> = signal
        .iter()
        .copied()
        .chain(std::iter::repeat(0.0))
        .take(total)
        .collect();

    let sim = SimBackend::new(SimConfig::default());
    let mut client = VoiceClient::new(ClientConfig {
        backend: Arc::new(sim.clone()),
        settings: VoiceSettings::default(),
        ns_options: flux_audio::ns::NsOptions::default(),
        playout: PlayoutConfig::default(),
        events: Arc::new(|_| {}),
    })
    .map_err(|e| e.to_string())?;
    let token = AccessToken::with_api_key(&key, &secret)
        .with_identity("native-publisher")
        .with_name("Native")
        .with_grants(VideoGrants {
            room_join: true,
            room: room.clone(),
            can_publish: true,
            can_subscribe: true,
            ..Default::default()
        })
        .to_jwt()
        .map_err(|e| e.to_string())?;
    let rt = tokio::runtime::Runtime::new().map_err(|e| e.to_string())?;
    rt.block_on(client.join(JoinRequest {
        url,
        token,
        bitrate: 256_000,
        dtx: false,
        muted: false,
        deafened: false,
        volumes: Default::default(),
    }))
    .map_err(|e| e.to_string())?;
    let (tap_tx, mut tap_rx) = rtrb::RingBuffer::new(total + 48_000 * 5);
    rt.block_on(client.set_send_tap(Some(tap_tx)))
        .map_err(|e| e.to_string())?;
    sim.play_into_mic(looped);
    println!("publishing");
    std::io::stdout().flush().ok();
    let mut ticks = 0;
    while !sim.mic_finished() {
        std::thread::sleep(Duration::from_millis(100));
        ticks += 1;
        if ticks % 10 == 0 {
            let s = client.stats();
            eprintln!(
                "{:>3}s {} {:.2} ms/frame (peak {:.2}), input overflows {}{}",
                ticks / 10,
                s.model,
                s.process_ms,
                s.process_max_ms,
                s.input_overflows,
                s.noise_fallback
                    .map(|f| format!(", {f}"))
                    .unwrap_or_default()
            );
        }
    }
    std::thread::sleep(Duration::from_millis(500));
    let stats = client.stats();
    eprintln!(
        "sent {} frames with {} ({}), engine {:.2} ms per frame",
        stats.frames_sent,
        stats.model,
        stats.noise_fallback.as_deref().unwrap_or("no fallback"),
        stats.process_ms
    );
    rt.block_on(client.leave());
    client.shutdown();

    let mut sent = Vec::new();
    while let Ok(chunk) = tap_rx.read_chunk(tap_rx.slots()) {
        if chunk.is_empty() {
            break;
        }
        let (a, b) = chunk.as_slices();
        sent.extend_from_slice(a);
        sent.extend_from_slice(b);
        chunk.commit_all();
    }
    if let Some(out) = out {
        std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
        wav::write_mono_i16(&out.join("sent.wav"), &sent, 48_000).map_err(|e| e.to_string())?;
        wav::write_mono_i16(&out.join("mic.wav"), &signal, 48_000).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The `--listen` mode (see the module docs).
fn run_listener(
    url: &str,
    key: &str,
    secret: &str,
    room: &str,
    seconds: f64,
    out: Option<PathBuf>,
) -> Result<(), String> {
    let sim = SimBackend::new(SimConfig::default());
    let mut client = VoiceClient::new(ClientConfig {
        backend: Arc::new(sim.clone()),
        settings: VoiceSettings::default(),
        ns_options: flux_audio::ns::NsOptions::default(),
        playout: PlayoutConfig::default(),
        events: Arc::new(|_| {}),
    })
    .map_err(|e| e.to_string())?;
    let token = AccessToken::with_api_key(key, secret)
        .with_identity("native-listener")
        .with_name("Native")
        .with_grants(VideoGrants {
            room_join: true,
            room: room.into(),
            can_publish: true,
            can_subscribe: true,
            ..Default::default()
        })
        .to_jwt()
        .map_err(|e| e.to_string())?;
    let rt = tokio::runtime::Runtime::new().map_err(|e| e.to_string())?;
    rt.block_on(client.join(JoinRequest {
        url: url.into(),
        token,
        bitrate: 256_000,
        dtx: false,
        muted: true,
        deafened: false,
        volumes: Default::default(),
    }))
    .map_err(|e| e.to_string())?;
    println!("listening");
    std::io::stdout().flush().ok();
    let wait = std::time::Instant::now();
    while client.stats().remote_tracks == 0 {
        if wait.elapsed() > Duration::from_secs(60) {
            return Err("no remote audio within 60 s".into());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    // Let NetEq settle, then record.
    std::thread::sleep(Duration::from_millis(1000));
    sim.start_recording();
    std::thread::sleep(Duration::from_secs_f64(seconds));
    let recording = sim.take_recording();
    let receive = rt.block_on(client.receive_stats());
    let stats = client.stats();
    rt.block_on(client.leave());
    client.shutdown();

    let samples = &recording.samples;
    let rms = (samples.iter().map(|v| v * v).sum::<f32>() / samples.len().max(1) as f32).sqrt();
    eprintln!(
        "heard {:.1} s at {} Hz, {:.1} dBFS; NetEq: packets {} lost {}, concealment events {}, \
         audible concealed {:.1} ms, jitter buffer {:.1} ms, NACKs sent {}; playout pulls {}",
        samples.len() as f64 / recording.rate as f64,
        recording.rate,
        20.0 * (rms + 1e-12).log10(),
        receive.packets_received,
        receive.packets_lost,
        receive.concealment_events,
        receive
            .concealed_samples
            .saturating_sub(receive.silent_concealed_samples) as f64
            / 48.0,
        receive.jitter_buffer_ms,
        receive.nack_count,
        stats.playout_pulls,
    );
    if let Some(out) = out {
        std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
        wav::write_mono_i16(&out.join("heard.wav"), samples, recording.rate)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
