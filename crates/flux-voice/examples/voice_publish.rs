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
//!
//! Calls are end-to-end encrypted (docs/E2EE.md), so every run needs frame
//! keys, given as 64 hex digits (32 bytes):
//!
//! * `--e2ee-key <hex>` is our own key, at ring index `--key-index <n>`
//!   (default 0), installed and chosen for sending before the room connects.
//!   Without it nothing can be sent (the engine reports `missingKey` for us).
//! * `--next-key <hex> --next-index <m> --install-at <s> --switch-at <s>`
//!   installs a second key of ours at index `m` mid-stream and switches the
//!   sender to it later, as an epoch change does (`e2ee_ready`, then
//!   `e2ee_execute`); the times count from the start of the clips.
//! * `--peer-key <identity>:<index>:<hex>` (repeatable) is another
//!   participant's key, for decrypting what they send (`--listen`).
//!
//! `--identity` sets ours (`native-publisher`, or `native-listener` with
//! `--listen`). `--reconnect-at <s>` makes LiveKit reconnect mid-stream,
//! `--reconnect full` (a new session that republishes the microphone) or
//! `resume`. The timeline (publishing, key installed, sender switched,
//! reconnect) goes to stdout as JSON lines with wall-clock times in ms, and
//! the engine's encryption and connection events to stderr, so a receiver's
//! recording can be lined up against them.

use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use flux_audio::wav;
use flux_voice::sim::{SimBackend, SimConfig};
use flux_voice::{
    ClientConfig, EventSink, JoinRequest, PlayoutConfig, VoiceClient, VoiceEvent, VoiceSettings,
};
use livekit_api::access_token::{AccessToken, VideoGrants};

fn main() {
    if let Err(e) = run() {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}

/// Wall-clock milliseconds, to line up with the browser's recording.
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// One timeline entry on stdout.
fn mark(event: &str, extra: serde_json::Value) {
    let mut line = serde_json::json!({ "event": event, "t": now_ms() });
    if let (Some(o), serde_json::Value::Object(e)) = (line.as_object_mut(), extra) {
        o.extend(e);
    }
    println!("{line}");
    std::io::stdout().flush().ok();
}

fn hex(s: &str) -> Result<Vec<u8>, String> {
    if !s.len().is_multiple_of(2) || !s.is_ascii() {
        return Err(format!("{s}: not hex bytes"));
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).map_err(|e| format!("{s}: {e}")))
        .collect()
}

/// `<identity>:<index>:<hex>`; the identity may itself contain colons.
fn peer_key(s: &str) -> Result<(String, u32, Vec<u8>), String> {
    let mut parts = s.rsplitn(3, ':');
    let (Some(key), Some(index), Some(identity)) = (parts.next(), parts.next(), parts.next())
    else {
        return Err(format!("{s}: expected <identity>:<index>:<hex>"));
    };
    let index = index.parse().map_err(|e| format!("{s}: {e}"))?;
    Ok((identity.to_string(), index, hex(key)?))
}

/// Prints the engine's encryption and connection events (stderr, JSON with
/// wall-clock ms).
fn events() -> EventSink {
    Arc::new(|e| {
        if let VoiceEvent::Encryption { .. } | VoiceEvent::Connection { .. } = &e {
            let mut v = serde_json::to_value(&e).unwrap_or_default();
            if let Some(o) = v.as_object_mut() {
                o.insert("t".into(), now_ms().into());
            }
            eprintln!("{v}");
        }
    })
}

/// Frame keys and when ours changes, from the command line.
#[derive(Default)]
struct Keys {
    identity: Option<String>,
    own: Option<Vec<u8>>,
    index: u32,
    next: Option<Vec<u8>>,
    next_index: u32,
    install_at: Option<f64>,
    switch_at: Option<f64>,
    peers: Vec<(String, u32, Vec<u8>)>,
}

impl Keys {
    /// Installs the keys and picks the send index, before the room
    /// connects: the engine keeps them for the call.
    fn apply(
        &self,
        rt: &tokio::runtime::Runtime,
        client: &VoiceClient,
        me: &str,
    ) -> Result<(), String> {
        if let Some(own) = &self.own {
            rt.block_on(client.set_e2ee_key(me.into(), self.index, own.clone()))
                .map_err(|e| e.to_string())?;
            client
                .set_send_key_index(self.index)
                .map_err(|e| e.to_string())?;
        }
        for (identity, index, key) in &self.peers {
            rt.block_on(client.set_e2ee_key(identity.clone(), *index, key.clone()))
                .map_err(|e| e.to_string())?;
        }
        Ok(())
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
    let mut keys = Keys::default();
    let mut reconnect_at: Option<f64> = None;
    let mut reconnect = "full".to_string();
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
            "--identity" => keys.identity = Some(val()?),
            "--e2ee-key" => keys.own = Some(hex(&val()?)?),
            "--key-index" => keys.index = val()?.parse().map_err(|e| format!("{e}"))?,
            "--next-key" => keys.next = Some(hex(&val()?)?),
            "--next-index" => keys.next_index = val()?.parse().map_err(|e| format!("{e}"))?,
            "--install-at" => keys.install_at = Some(val()?.parse().map_err(|e| format!("{e}"))?),
            "--switch-at" => keys.switch_at = Some(val()?.parse().map_err(|e| format!("{e}"))?),
            "--peer-key" => keys.peers.push(peer_key(&val()?)?),
            "--reconnect-at" => reconnect_at = Some(val()?.parse().map_err(|e| format!("{e}"))?),
            "--reconnect" => reconnect = val()?,
            other => return Err(format!("unknown argument {other}")),
        }
    }
    if listen {
        return run_listener(&url, &key, &secret, &room, seconds, out, &keys);
    }
    if keys.next.is_some() && keys.switch_at.is_none() {
        return Err("--next-key needs --switch-at".into());
    }
    let scenario = match reconnect.as_str() {
        "full" => livekit::SimulateScenario::FullReconnect,
        "resume" => livekit::SimulateScenario::SignalReconnect,
        other => return Err(format!("--reconnect {other}: full or resume")),
    };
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
        events: events(),
    })
    .map_err(|e| e.to_string())?;
    let identity = keys
        .identity
        .clone()
        .unwrap_or_else(|| "native-publisher".into());
    let rt = tokio::runtime::Runtime::new().map_err(|e| e.to_string())?;
    keys.apply(&rt, &client, &identity)?;
    let token = AccessToken::with_api_key(&key, &secret)
        .with_identity(&identity)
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
    mark(
        "publishing",
        serde_json::json!({
            "identity": identity,
            "keyIndex": keys.own.as_ref().map(|_| keys.index),
        }),
    );
    let started = Instant::now();
    let mut installed = keys.next.is_none();
    let mut switched = keys.switch_at.is_none();
    let mut ticks = 0;
    while !sim.mic_finished() {
        std::thread::sleep(Duration::from_millis(100));
        let at = started.elapsed().as_secs_f64();
        if !installed && at >= keys.install_at.unwrap_or(0.0) {
            installed = true;
            let next = keys.next.clone().unwrap_or_default();
            rt.block_on(client.set_e2ee_key(identity.clone(), keys.next_index, next))
                .map_err(|e| e.to_string())?;
            mark(
                "installed",
                serde_json::json!({ "keyIndex": keys.next_index }),
            );
        }
        if installed && !switched && at >= keys.switch_at.unwrap_or(0.0) {
            switched = true;
            let index = if keys.next.is_some() {
                keys.next_index
            } else {
                keys.index
            };
            client
                .set_send_key_index(index)
                .map_err(|e| e.to_string())?;
            mark("switched", serde_json::json!({ "keyIndex": index }));
        }
        if reconnect_at.is_some_and(|r| at >= r) {
            reconnect_at = None;
            mark("reconnect", serde_json::json!({ "kind": reconnect }));
            rt.block_on(client.simulate_scenario(scenario))
                .map_err(|e| e.to_string())?;
        }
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
    keys: &Keys,
) -> Result<(), String> {
    let sim = SimBackend::new(SimConfig::default());
    let mut client = VoiceClient::new(ClientConfig {
        backend: Arc::new(sim.clone()),
        settings: VoiceSettings::default(),
        ns_options: flux_audio::ns::NsOptions::default(),
        playout: PlayoutConfig::default(),
        events: events(),
    })
    .map_err(|e| e.to_string())?;
    let identity = keys
        .identity
        .clone()
        .unwrap_or_else(|| "native-listener".into());
    let rt = tokio::runtime::Runtime::new().map_err(|e| e.to_string())?;
    keys.apply(&rt, &client, &identity)?;
    let token = AccessToken::with_api_key(key, secret)
        .with_identity(&identity)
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
    mark("listening", serde_json::json!({ "identity": identity }));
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
    mark("recording", serde_json::json!({}));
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
