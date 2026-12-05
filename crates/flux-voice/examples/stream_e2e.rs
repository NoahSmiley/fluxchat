//! The native stream, measured (docs/STREAMING.md, "Measured, not assumed").
//!
//! The stream publisher (`flux_voice::StreamClient`) streams the synthetic source (every
//! frame stamped with its number and capture time) or a real display into a LiveKit room;
//! viewers decode it and read the stamps back from the pixels:
//!
//! * a native viewer in this process (LiveKit's Rust SDK, hardware decode; it decodes HEVC);
//! * a headless Chromium viewer (livekit-client, the app's FluxKeyProvider), through
//!   `interop/stream-view.mjs` (H.264 and AV1 only: Chromium's build here has no HEVC).
//!
//! Each reports glass-to-glass latency (stamp to decoded frame, same machine and wall clock),
//! frames lost and where (capture, encoder, WebRTC, network or decode), resolution, frame
//! rate and bitrate achieved, and PSNR / SSIM of the decoded luma against the source.
//!
//! ```text
//! livekit-server --config <yaml with port 7890 and video/h265>      # a throwaway SFU
//! cargo run --release -p flux-voice --features harness --example stream_e2e -- \
//!     --url ws://127.0.0.1:7890 --size 2560x1440@120 --codec hevc --seconds 20 \
//!     --native-viewer --browser --chromium <chrome-headless-shell>
//! ```
//!
//! `--no-e2ee` publishes without frame encryption (to measure what it costs), `--uplink-loss
//! 0.02` loses that share of the publisher's outgoing RTP (webrtc-sys's network simulator),
//! `--uplink-burst 0.004,0.2` loses it in bursts instead (Gilbert-Elliott: good to bad, bad to
//! good; here 2% in bursts of 5 packets on average), `--downlink-loss` / `--downlink-burst` the
//! same for what the native viewer receives, `--uplink-kbps` / `--downlink-kbps` (with
//! `--queue-ms`, 200 by default) put a bottleneck link in either direction,
//! `--target display:<id>` streams a real display instead (no stamps: delivery only),
//! `--browser-publish` runs the old path instead: Chromium publishing a stamped canvas with
//! the webview's screen share settings (H.264 through libwebrtc's own encoder).
//!
//! The last line is one JSON object with everything measured.

#![recursion_limit = "256"]

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use flux_stream::synthetic::{wall_us, Renderer};
use flux_voice::stream::StreamStats;
use flux_voice::{
    EventSink, StreamClient, StreamCodec, StreamMode, StreamPreset, StreamRequest, VoiceEvent,
};
use futures_util::StreamExt;
use livekit::e2ee::key_provider::{KeyProvider, KeyProviderOptions};
use livekit::e2ee::{E2eeOptions, EncryptionType};
use livekit::prelude::*;
use livekit::webrtc::prelude::VideoBuffer;
use livekit::webrtc::video_stream::native::{NativeVideoStream, NativeVideoStreamOptions};
use livekit_api::access_token::{AccessToken, VideoGrants};
use parking_lot::Mutex;
use serde_json::json;

struct Args {
    url: String,
    key: String,
    secret: String,
    room: String,
    size: (u32, u32, u32),
    target: Option<String>,
    preset: StreamPreset,
    mode: StreamMode,
    codec: StreamCodec,
    seconds: u64,
    e2ee: bool,
    native_viewer: bool,
    browser: bool,
    browser_publish: bool,
    chromium: Option<String>,
    uplink_loss: f32,
    uplink_burst: Option<(f32, f32)>,
    downlink_loss: f32,
    downlink_burst: Option<(f32, f32)>,
    uplink_kbps: u32,
    downlink_kbps: u32,
    queue_ms: u32,
    bitrate_kbps: Option<u64>,
    quality_every: u32,
    audio: bool,
    rtx: bool,
    layers: u32,
    label: String,
    dump: PathBuf,
}

fn parse_args() -> Result<Args, String> {
    let mut a = Args {
        url: "ws://127.0.0.1:7890".into(),
        key: "fluxdevkey".into(),
        secret: "fluxdevsecret_that_is_at_least_32chars_long".into(),
        room: format!("stream-e2e-{}", wall_us() % 1_000_000_000),
        size: (2560, 1440, 60),
        target: None,
        preset: StreamPreset::Source,
        mode: StreamMode::Motion,
        codec: StreamCodec::Hevc,
        seconds: 15,
        e2ee: true,
        native_viewer: false,
        browser: false,
        browser_publish: false,
        chromium: None,
        uplink_loss: 0.0,
        uplink_burst: None,
        downlink_loss: 0.0,
        downlink_burst: None,
        uplink_kbps: 0,
        downlink_kbps: 0,
        queue_ms: 200,
        bitrate_kbps: None,
        quality_every: 30,
        audio: true,
        rtx: true,
        layers: 1,
        label: String::new(),
        dump: std::env::temp_dir().join("flux-stream-e2e"),
    };
    let mut it = std::env::args().skip(1);
    while let Some(flag) = it.next() {
        let mut val = || it.next().ok_or(format!("{flag} needs a value"));
        let json_str = |v: String| format!("\"{v}\"");
        match flag.as_str() {
            "--url" => a.url = val()?,
            "--key" => a.key = val()?,
            "--secret" => a.secret = val()?,
            "--room" => a.room = val()?,
            "--size" => {
                let v = val()?;
                let (wh, fps) = v.split_once('@').ok_or("--size WxH@FPS")?;
                let (w, h) = wh.split_once('x').ok_or("--size WxH@FPS")?;
                a.size = (
                    w.parse().map_err(|e| format!("{e}"))?,
                    h.parse().map_err(|e| format!("{e}"))?,
                    fps.parse().map_err(|e| format!("{e}"))?,
                );
            }
            "--target" => a.target = Some(val()?),
            "--preset" => {
                a.preset = serde_json::from_str(&json_str(val()?)).map_err(|e| e.to_string())?
            }
            "--mode" => {
                a.mode = serde_json::from_str(&json_str(val()?)).map_err(|e| e.to_string())?
            }
            "--codec" => {
                a.codec = serde_json::from_str(&json_str(val()?)).map_err(|e| e.to_string())?
            }
            "--seconds" => a.seconds = val()?.parse().map_err(|e| format!("{e}"))?,
            "--no-e2ee" => a.e2ee = false,
            "--native-viewer" => a.native_viewer = true,
            "--browser" => a.browser = true,
            "--browser-publish" => a.browser_publish = true,
            "--chromium" => a.chromium = Some(val()?),
            "--uplink-loss" => a.uplink_loss = val()?.parse().map_err(|e| format!("{e}"))?,
            "--uplink-burst" => a.uplink_burst = Some(pair(&val()?)?),
            "--downlink-loss" => a.downlink_loss = val()?.parse().map_err(|e| format!("{e}"))?,
            "--downlink-burst" => a.downlink_burst = Some(pair(&val()?)?),
            "--uplink-kbps" => a.uplink_kbps = val()?.parse().map_err(|e| format!("{e}"))?,
            "--downlink-kbps" => a.downlink_kbps = val()?.parse().map_err(|e| format!("{e}"))?,
            "--queue-ms" => a.queue_ms = val()?.parse().map_err(|e| format!("{e}"))?,
            "--bitrate" => a.bitrate_kbps = Some(val()?.parse().map_err(|e| format!("{e}"))?),
            "--quality-every" => a.quality_every = val()?.parse().map_err(|e| format!("{e}"))?,
            "--no-audio" => a.audio = false,
            "--no-rtx" => a.rtx = false,
            "--layers" => a.layers = val()?.parse().map_err(|e| format!("{e}"))?,
            "--label" => a.label = val()?,
            "--dump" => a.dump = val()?.into(),
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(a)
}

/// `p,r`.
fn pair(v: &str) -> Result<(f32, f32), String> {
    let (p, r) = v.split_once(',').ok_or("expected p,r")?;
    Ok((
        p.parse().map_err(|e| format!("{e}"))?,
        r.parse().map_err(|e| format!("{e}"))?,
    ))
}

impl Args {
    fn simulates(&self) -> bool {
        self.uplink_loss > 0.0
            || self.uplink_burst.is_some()
            || self.downlink_loss > 0.0
            || self.downlink_burst.is_some()
            || self.uplink_kbps > 0
            || self.downlink_kbps > 0
    }
}

fn token(a: &Args, identity: &str, sources: &[&str]) -> Result<String, String> {
    AccessToken::with_api_key(&a.key, &a.secret)
        .with_identity(identity)
        .with_name(identity)
        .with_grants(VideoGrants {
            room_join: true,
            room: a.room.clone(),
            can_publish: !sources.is_empty(),
            can_publish_sources: sources.iter().map(|s| s.to_string()).collect(),
            can_subscribe: true,
            ..Default::default()
        })
        .to_jwt()
        .map_err(|e| e.to_string())
}

fn random_key() -> Vec<u8> {
    use std::io::Read;
    let mut k = vec![0u8; 32];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut k))
        .expect("random key");
    k
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// What a viewer saw: per stamped frame, its number, latency and decoded size.
#[derive(Default)]
struct Seen {
    frames: Vec<(u32, i64, u32, u32)>,
    /// Wall clock (microseconds) when each stamped frame arrived, in arrival order.
    arrivals: Vec<u64>,
    /// Sampled luma for quality: frame number, size, pixels.
    samples: Vec<(u32, u32, u32, Vec<u8>)>,
    unstamped: u64,
    codec: String,
    first_at: Option<Instant>,
}

fn percentile(v: &mut [i64], p: f64) -> f64 {
    if v.is_empty() {
        return f64::NAN;
    }
    v.sort_unstable();
    let i = ((v.len() - 1) as f64 * p).round() as usize;
    v[i] as f64 / 1000.0
}

/// Quality of sampled frames against the source renderer at the stream's capture size; only
/// frames decoded at that size compare (a smaller rung would mix in its scaling).
fn quality(samples: &[(u32, u32, u32, Vec<u8>)], capture: (u32, u32)) -> serde_json::Value {
    let mut renderer: Option<Renderer> = None;
    let (mut psnr, mut ssim, mut n, mut min_psnr) = (0.0, 0.0, 0, f64::MAX);
    let mut other_size = 0;
    for (frame, w, h, y) in samples {
        if (*w, *h) != capture {
            other_size += 1;
            continue;
        }
        let r = renderer.get_or_insert_with(|| Renderer::new(capture.0, capture.1));
        let want = r.render_luma(*frame as u64);
        let band = stamp::band_height(*w, *h) as usize;
        let (p, s) = luma_quality(&want, y, *w as usize, *h as usize, band);
        psnr += p;
        ssim += s;
        min_psnr = f64::min(min_psnr, p);
        n += 1;
    }
    if n == 0 {
        return json!({ "frames": 0, "otherSize": other_size });
    }
    json!({
        "frames": n,
        "psnrDb": (psnr / n as f64 * 100.0).round() / 100.0,
        "minPsnrDb": (min_psnr * 100.0).round() / 100.0,
        "ssim": (ssim / n as f64 * 10000.0).round() / 10000.0,
        "otherSize": other_size,
    })
}

/// Summarizes a viewer's frames: latency, loss (frames missing between the first and last
/// stamp seen), frame rate and sizes.
fn summarize(
    seen: &Seen,
    first_sent: u32,
    last_sent: u32,
    capture: (u32, u32),
    seconds: f64,
    fps_hint: u32,
) -> serde_json::Value {
    let mut lat: Vec<i64> = seen.frames.iter().map(|f| f.1).collect();
    let skip = seen.frames.iter().map(|f| f.0).min().unwrap_or(0) + fps_hint * 2;
    let mut steady: Vec<i64> = seen
        .frames
        .iter()
        .filter(|f| f.0 >= skip)
        .map(|f| f.1)
        .collect();
    let mut start: Vec<i64> = seen
        .frames
        .iter()
        .filter(|f| f.0 < skip)
        .map(|f| f.1)
        .collect();
    let mut numbers: Vec<u32> = seen.frames.iter().map(|f| f.0).collect();
    numbers.sort_unstable();
    numbers.dedup();
    let (first, last) = (numbers.first().copied(), numbers.last().copied());
    let span = match (first, last) {
        (Some(f), Some(l)) => (l - f + 1) as u64,
        _ => 0,
    };
    let mut sizes: BTreeMap<String, u64> = BTreeMap::new();
    for f in &seen.frames {
        *sizes.entry(format!("{}x{}", f.2, f.3)).or_default() += 1;
    }
    let repeats = seen.frames.len() as u64 - numbers.len() as u64;
    // Freezes: gaps of 100 ms and more between frames; stalled time: everything over one frame
    // interval in gaps longer than two.
    let interval_us = 1_000_000 / fps_hint.max(1) as u64;
    let (mut freezes, mut frozen_us, mut stalled_us, mut max_gap_us) = (0u64, 0u64, 0u64, 0u64);
    for w in seen.arrivals.windows(2) {
        let gap = w[1].saturating_sub(w[0]);
        max_gap_us = max_gap_us.max(gap);
        if gap >= 100_000 {
            freezes += 1;
            frozen_us += gap;
        }
        if gap > 2 * interval_us {
            stalled_us += gap - interval_us;
        }
    }
    json!({
        "freezes": freezes,
        "frozenMs": frozen_us / 1000,
        "stalledMs": stalled_us / 1000,
        "maxGapMs": max_gap_us / 1000,
        "codec": seen.codec,
        "framesDecoded": seen.frames.len(),
        "uniqueFrames": numbers.len(),
        "repeats": repeats,
        "unstamped": seen.unstamped,
        "firstFrame": first,
        "lastFrame": last,
        "missingInSpan": span.saturating_sub(numbers.len() as u64),
        "sentSpan": [first_sent, last_sent],
        "fps": (numbers.len() as f64 / seconds * 10.0).round() / 10.0,
        "latencyMs": {
            "p50": percentile(&mut lat, 0.5),
            "p95": percentile(&mut lat, 0.95),
            "p99": percentile(&mut lat, 0.99),
            "max": percentile(&mut lat, 1.0),
            "min": percentile(&mut lat, 0.0),
        },
        // Past the first two seconds (the estimator settling, keyframes for joining viewers).
        "steadyLatencyMs": {
            "p50": percentile(&mut steady, 0.5),
            "p95": percentile(&mut steady, 0.95),
            "p99": percentile(&mut steady, 0.99),
            "max": percentile(&mut steady, 1.0),
        },
        // The first two seconds alone (the first keyframes on a slow link).
        "startLatencyMs": {
            "p50": percentile(&mut start, 0.5),
            "p95": percentile(&mut start, 0.95),
            "p99": percentile(&mut start, 0.99),
            "max": percentile(&mut start, 1.0),
        },
        "sizes": sizes,
        "quality": quality(&seen.samples, capture),
    })
}

fn main() {
    env_logger_init();
    if let Err(e) = run() {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}

fn env_logger_init() {
    struct L;
    impl log::Log for L {
        fn enabled(&self, m: &log::Metadata) -> bool {
            // FLUX_HARNESS_WEBRTC_LOG=1 adds libwebrtc's own log (bandwidth estimation, pacer).
            if m.target() == "libwebrtc" {
                return match std::env::var("FLUX_HARNESS_WEBRTC_LOG").as_deref() {
                    Ok("verbose") => true,
                    Ok(_) => m.level() <= log::Level::Info,
                    Err(_) => false,
                };
            }
            // FLUX_HARNESS_DEBUG=1 adds the stream's debug lines (every rate change).
            if m.target().starts_with("flux_voice::stream")
                && m.level() == log::Level::Debug
                && std::env::var_os("FLUX_HARNESS_DEBUG").is_some()
            {
                return true;
            }
            m.level() <= log::Level::Info && m.target().starts_with("flux")
        }
        fn log(&self, r: &log::Record) {
            if self.enabled(r.metadata()) {
                // Seconds since the process started, to line events up.
                static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
                let t = START.get_or_init(Instant::now).elapsed().as_secs_f64();
                eprintln!("[{t:8.3} {}] {}", r.level(), r.args());
            }
        }
        fn flush(&self) {}
    }
    static LOGGER: L = L;
    let _ = log::set_logger(&LOGGER);
    log::set_max_level(log::LevelFilter::Trace);
}

fn run() -> Result<(), String> {
    let a = parse_args()?;
    if !a.rtx {
        webrtc_sys::flux::set_video_rtx(false);
    }
    if a.simulates() {
        // Before any peer connection factory exists.
        std::env::set_var("FLUX_NET_SIM", "1");
    }
    // FLUX_HARNESS_TRIALS="Key=value;Key2=value2": extra libwebrtc field trials, to compare.
    if let Ok(trials) = std::env::var("FLUX_HARNESS_TRIALS") {
        for t in trials.split(';').filter(|t| !t.is_empty()) {
            if let Some((k, v)) = t.split_once('=') {
                webrtc_sys::flux::set_field_trial(k, v);
            }
        }
    }
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let me = "harness-stream";
    let key = random_key();
    let keys = a.e2ee.then(|| vec![(me.to_string(), 0u32, key.clone())]);
    let capture = (a.size.0 & !1, a.size.1 & !1);
    let started = Instant::now();

    // The old path: Chromium publishes, the viewers watch it.
    if a.browser_publish {
        return run_browser_publish(&a, &rt, &key);
    }

    // Viewers first, so they see the stream from its first frame.
    let native = if a.native_viewer {
        Some(start_native_viewer(&a, &rt, keys.clone())?)
    } else {
        None
    };
    let browser = if a.browser {
        Some(start_browser_viewer(&a, keys.as_ref(), "harness-stream")?)
    } else {
        None
    };

    let last_stats: Arc<Mutex<Option<StreamStats>>> = Arc::new(Mutex::new(None));
    let per_second: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
    let (ls, ps) = (last_stats.clone(), per_second.clone());
    let events: EventSink = Arc::new(move |e: VoiceEvent| match e {
        VoiceEvent::StreamStats { stats } => {
            ps.lock().push(json!({
                "t": started.elapsed().as_secs_f32(),
                "size": format!("{}x{}", stats.width, stats.height),
                "fps": stats.fps,
                "captureFps": stats.capture_fps,
                "encodedFps": stats.encoded_fps,
                "encodeMs": stats.encode_ms,
                "encodeMaxMs": stats.encode_max_ms,
                "kbps": stats.bitrate_kbps.round(),
                "targetKbps": stats.target_kbps.round(),
                "availKbps": stats.available_outgoing_kbps.round(),
                "rttMs": stats.rtt_ms,
                "sendDelayMs": stats.packet_send_delay_ms,
                "lost": stats.fraction_lost,
                "layers": stats.layers.iter().map(|l| json!([
                    format!("{}x{}", l.width, l.height),
                    l.target_kbps.round(),
                    l.bitrate_kbps.round(),
                    (l.encode_ms * 100.0).round() / 100.0,
                ])).collect::<Vec<_>>(),
            }));
            eprintln!(
                "[stats] {}x{}@{} cap {:.0} enc {:.0} fps, {:.2}/{:.2} ms, {:.0} kbps (target {:.0}, avail {:.0}), drops q{} e{} s{} w{}, kf {}/{} req, nack {} pli {}",
                stats.width, stats.height, stats.fps, stats.capture_fps, stats.encoded_fps,
                stats.encode_ms, stats.encode_max_ms, stats.bitrate_kbps, stats.target_kbps,
                stats.available_outgoing_kbps, stats.dropped_queue, stats.dropped_encoder,
                stats.dropped_send, stats.dropped_webrtc, stats.keyframes, stats.keyframe_requests,
                stats.nack_count, stats.pli_count
            );
            *ls.lock() = Some(*stats);
        }
        VoiceEvent::StreamState { state, error } => eprintln!("[state] {state:?} {error:?}"),
        VoiceEvent::StreamEncryption { identity, state } => {
            eprintln!("[encryption] {identity} {state:?}")
        }
        _ => {}
    });
    let client = StreamClient::new(events).map_err(|e| e.to_string())?;
    if a.e2ee {
        rt.block_on(client.set_stream_key(me.into(), 0, key.clone()))
            .map_err(|e| e.to_string())?;
        client
            .set_stream_send_key_index(0)
            .map_err(|e| e.to_string())?;
    } else {
        client.measure_without_encryption(true);
    }
    use webrtc_sys::flux::LossModel;
    if let Some((p, r)) = a.uplink_burst {
        webrtc_sys::flux::net_sim_uplink(LossModel::GilbertElliott { p, r });
    } else if a.uplink_loss > 0.0 {
        webrtc_sys::flux::net_sim_uplink(LossModel::Random(a.uplink_loss));
    }
    let down = match a.downlink_burst {
        Some((p, r)) => LossModel::GilbertElliott { p, r },
        None if a.downlink_loss > 0.0 => LossModel::Random(a.downlink_loss),
        None => LossModel::None,
    };
    webrtc_sys::flux::net_sim_configure(down, 0.0, (0, 0), 0x5eed);
    webrtc_sys::flux::net_sim_rate(a.uplink_kbps, a.downlink_kbps, a.queue_ms);
    let target = a
        .target
        .clone()
        .unwrap_or_else(|| format!("synthetic:{}x{}@{}", a.size.0, a.size.1, a.size.2));
    let info = rt
        .block_on(client.start(StreamRequest {
            url: a.url.clone(),
            token: token(&a, me, &["screen_share", "screen_share_audio"])?,
            target_id: target.clone(),
            preset: a.preset,
            mode: a.mode,
            codec: a.codec,
            audio: a.audio,
            cursor: true,
            bitrate_kbps: a.bitrate_kbps,
            layers: a.layers,
        }))
        .map_err(|e| e.to_string())?;
    eprintln!(
        "[start] {}",
        serde_json::to_string(&info).unwrap_or_default()
    );
    let t0 = Instant::now();
    std::thread::sleep(Duration::from_secs(a.seconds));
    let stats = rt.block_on(client.stats());
    let secs = t0.elapsed().as_secs_f64();
    rt.block_on(client.stop());
    let net = webrtc_sys::flux::net_stats();

    let native_seen = native.map(|n| finish_native(&rt, n));
    let browser_seen = match browser {
        Some(b) => Some(finish_browser(b)?),
        None => None,
    };

    // The synthetic source numbers frames from 0; frames_captured is how many it made.
    let last_sent = stats.frames_captured.saturating_sub(1) as u32;
    let per = per_second.lock().clone();
    let mean = |f: &str| {
        let v: Vec<f64> = per.iter().skip(2).filter_map(|p| p[f].as_f64()).collect();
        (v.iter().sum::<f64>() / v.len().max(1) as f64 * 100.0).round() / 100.0
    };
    let max = |f: &str| {
        per.iter()
            .skip(2)
            .filter_map(|p| p[f].as_f64())
            .fold(0.0, f64::max)
    };
    let report = json!({
        "label": a.label,
        "target": target,
        "codec": info.codec,
        "negotiated": stats.negotiated_codec,
        "e2ee": a.e2ee,
        "mode": format!("{:?}", a.mode).to_lowercase(),
        "rtx": a.rtx,
        "uplinkLoss": a.uplink_loss,
        "uplinkBurst": a.uplink_burst.map(|(p, r)| json!([p, r])),
        "downlinkLoss": a.downlink_loss,
        "downlinkBurst": a.downlink_burst.map(|(p, r)| json!([p, r])),
        "uplinkKbps": a.uplink_kbps,
        "downlinkKbps": a.downlink_kbps,
        "capture": format!("{}x{}@{}", capture.0, capture.1, a.size.2),
        "seconds": (secs * 10.0).round() / 10.0,
        "publisher": {
            "presetKbps": stats.preset_kbps,
            "firstTargetKbps": stats.first_target_kbps,
            "finalTargetKbps": stats.target_kbps,
            "meanKbps": mean("kbps"),
            "captureFps": mean("captureFps"),
            "encodedFps": mean("encodedFps"),
            "encodeMsMean": mean("encodeMs"),
            "encodeMsMax": max("encodeMaxMs"),
            "sendDelayMs": stats.packet_send_delay_ms,
            "framesCaptured": stats.frames_captured,
            "framesRepeated": stats.frames_repeated,
            "framesEncoded": stats.frames_encoded,
            "framesSent": stats.frames_sent,
            "rtpFramesEncoded": stats.rtp_frames_encoded,
            "rtpFramesSent": stats.rtp_frames_sent,
            "drops": {
                "captureQueue": stats.dropped_queue,
                "encoder": stats.dropped_encoder,
                "send": stats.dropped_send,
                "webrtc": stats.dropped_webrtc,
                "detailRate": stats.skipped_rate,
                "notEncrypted": stats.skipped_insecure,
            },
            "keyframes": stats.keyframes,
            "keyframeRequests": stats.keyframe_requests,
            "resolutionChanges": stats.resolution_changes,
            "layers": serde_json::to_value(&stats.layers).unwrap_or_default(),
            "finalSize": format!("{}x{}@{}", stats.width, stats.height, stats.fps),
            "nack": stats.nack_count,
            "pli": stats.pli_count,
            "retransmitted": stats.retransmitted_packets,
            "rttMs": stats.rtt_ms,
            "audioFramesSent": stats.audio_frames_sent,
            "netSim": {
                "rtpOut": net.rtp_out,
                "rtpOutDropped": net.rtp_out_dropped,
                "rtpIn": net.rtp_in,
                "rtpInDropped": net.rtp_dropped,
                "upQueueDropped": net.up_queue_dropped,
                "downQueueDropped": net.down_queue_dropped,
            },
        },
        "native": native_seen.as_ref().map(|(s, extra)| {
            let mut v = summarize(s, 0, last_sent, capture, secs, a.size.2);
            v["webrtc"] = extra.clone();
            v
        }),
        "browser": browser_seen.as_ref().map(|(s, extra)| {
            let mut v = summarize(s, 0, last_sent, capture, secs, a.size.2);
            v["webrtc"] = extra.clone();
            v
        }),
        "perSecond": per,
    });
    println!("{report}");
    let _ = std::fs::remove_dir_all(&a.dump);
    Ok(())
}

struct NativeViewer {
    stop: Arc<AtomicBool>,
    seen: Arc<Mutex<Seen>>,
    track: Arc<Mutex<Option<RemoteVideoTrack>>>,
}

/// Stops the native viewer: what it saw, and its receiver's view (libwebrtc's inbound stats).
fn finish_native(rt: &tokio::runtime::Runtime, n: NativeViewer) -> (Seen, serde_json::Value) {
    use livekit::webrtc::stats::RtcStats;
    let track = n.track.lock().clone();
    let mut webrtc = json!({});
    if let Some(track) = track {
        if let Ok(stats) = rt.block_on(track.get_stats()) {
            for st in stats {
                if let RtcStats::InboundRtp(i) = st {
                    if i.stream.kind != "video" {
                        continue;
                    }
                    let n = i.inbound.jitter_buffer_emitted_count.max(1) as f64;
                    let d = i.inbound.frames_decoded.max(1) as f64;
                    webrtc = json!({
                        "framesReceived": i.inbound.frames_received,
                        "framesDecoded": i.inbound.frames_decoded,
                        "framesDropped": i.inbound.frames_dropped,
                        "keyFramesDecoded": i.inbound.key_frames_decoded,
                        "packetsReceived": i.received.packets_received,
                        "packetsLost": i.received.packets_lost,
                        "retransmittedPacketsReceived": i.inbound.retransmitted_packets_received,
                        "nackCount": i.inbound.nack_count,
                        "pliCount": i.inbound.pli_count,
                        "firCount": i.inbound.fir_count,
                        "freezeCount": i.inbound.freeze_count,
                        "totalFreezesDuration": i.inbound.total_freeze_duration,
                        "jitterBufferMs": i.inbound.jitter_buffer_delay / n * 1000.0,
                        "jitterBufferTargetMs": i.inbound.jitter_buffer_target_delay / n * 1000.0,
                        "decodeMs": i.inbound.total_decode_time / d * 1000.0,
                        "processingMs": i.inbound.total_processing_delay / d * 1000.0,
                        "fecPacketsReceived": i.inbound.fec_packets_received,
                    });
                }
            }
        }
    }
    n.stop.store(true, Ordering::Relaxed);
    std::thread::sleep(Duration::from_millis(200));
    (std::mem::take(&mut *n.seen.lock()), webrtc)
}

/// A LiveKit Rust subscriber that decodes the stream (VideoToolbox) and reads every stamp.
fn start_native_viewer(
    a: &Args,
    rt: &tokio::runtime::Runtime,
    keys: Option<Vec<(String, u32, Vec<u8>)>>,
) -> Result<NativeViewer, String> {
    let mut options = RoomOptions::default();
    options.auto_subscribe = true;
    options.adaptive_stream = false;
    options.dynacast = false;
    if let Some(keys) = &keys {
        let provider = KeyProvider::new(KeyProviderOptions {
            ratchet_window_size: 0,
            failure_tolerance: 10,
            key_ring_size: 16,
            ..KeyProviderOptions::default()
        });
        for (id, index, key) in keys {
            provider.set_key(&ParticipantIdentity(id.clone()), *index as i32, key.clone());
        }
        options.encryption = Some(E2eeOptions {
            encryption_type: EncryptionType::Gcm,
            key_provider: provider,
        });
    }
    let token = token(a, "harness-viewer-native", &[])?;
    let (room, mut events) = rt
        .block_on(Room::connect(&a.url, &token, options))
        .map_err(|e| e.to_string())?;
    let stop = Arc::new(AtomicBool::new(false));
    let seen = Arc::new(Mutex::new(Seen::default()));
    let subscribed: Arc<Mutex<Option<RemoteVideoTrack>>> = Arc::new(Mutex::new(None));
    let (s2, seen2, sub2) = (stop.clone(), seen.clone(), subscribed.clone());
    let every = a.quality_every.max(1);
    let handle = rt.handle().clone();
    rt.spawn(async move {
        let _room = room;
        while let Some(ev) = events.recv().await {
            if let RoomEvent::E2eeStateChanged { participant, state } = &ev {
                eprintln!("[viewer-e2ee] {} {state:?}", participant.identity());
            }
            if let RoomEvent::TrackSubscribed {
                track: RemoteTrack::Video(track),
                publication,
                ..
            } = ev
            {
                seen2.lock().codec = publication.mime_type();
                *sub2.lock() = Some(track.clone());
                let (s3, seen3) = (s2.clone(), seen2.clone());
                let h2 = handle.clone();
                std::thread::Builder::new()
                    .name("native-viewer".into())
                    .spawn(move || {
                        // Unbounded: a frame the viewer is slow to read is late, never lost.
                        let mut stream = NativeVideoStream::with_options(
                            track.rtc_track(),
                            NativeVideoStreamOptions {
                                queue_size_frames: Some(0),
                            },
                        );
                        while !s3.load(Ordering::Relaxed) {
                            let next = h2.block_on(async {
                                tokio::time::timeout(Duration::from_millis(100), stream.next())
                                    .await
                            });
                            let frame = match next {
                                Ok(Some(f)) => f,
                                Ok(None) => break,
                                Err(_) => continue,
                            };
                            let arrived = wall_us();
                            let mut seen = seen3.lock();
                            seen.first_at.get_or_insert_with(Instant::now);
                            let read = with_luma(frame.buffer.as_ref(), |y, ys, w, h, full| {
                                stamp::read(y, ys, w, h).map(|(n, t)| {
                                    let sample = (n % every == 0).then(|| {
                                        let mut luma = Vec::with_capacity((w * h) as usize);
                                        for r in 0..h as usize {
                                            luma.extend_from_slice(&y[r * ys..r * ys + w as usize]);
                                        }
                                        if full {
                                            // Back to video range, to compare with the source.
                                            for v in luma.iter_mut() {
                                                *v = (16 + (*v as u32 * 219 + 127) / 255) as u8;
                                            }
                                        }
                                        luma
                                    });
                                    (n, t, w, h, sample)
                                })
                            });
                            match read.flatten() {
                                Some((n, t, w, h, sample)) => {
                                    let t = stamp::unwrap_time(t, arrived);
                                    seen.frames.push((n, arrived as i64 - t as i64, w, h));
                                    seen.arrivals.push(arrived);
                                    if let Some(luma) = sample {
                                        seen.samples.push((n, w, h, luma));
                                    }
                                }
                                None => seen.unstamped += 1,
                            }
                        }
                    })
                    .ok();
            }
        }
    });
    Ok(NativeViewer {
        stop,
        seen,
        track: subscribed,
    })
}

/// Runs `f` on a decoded frame's luma plane: straight from the decoder's NV12 pixel buffer
/// when it is one (no conversion), else through an I420 copy.
/// `full`: the luma is full range (0-255), as libwebrtc's VideoToolbox decoder outputs it;
/// the source is video range (16-235).
fn with_luma<R>(
    buf: &dyn VideoBuffer,
    f: impl FnOnce(&[u8], usize, u32, u32, bool) -> R,
) -> Option<R> {
    if let Some(native) = buf.as_native() {
        let pb = native.get_cv_pixel_buffer();
        if !pb.is_null() {
            // SAFETY: a live CVPixelBuffer owned by the frame; retained for this scope.
            let s = unsafe { flux_stream::mac::Surface::retain(pb) };
            let format = s.pixel_format();
            let full = format == u32::from_be_bytes(*b"420f");
            if full || format == u32::from_be_bytes(*b"420v") {
                let m = s.read();
                let (y, stride) = m.plane(0);
                return Some(f(y, stride, s.width(), s.height(), full));
            }
        }
        return None;
    }
    if let Some(i) = buf.as_i420() {
        let (y, _, _) = i.data();
        let (ys, _, _) = i.strides();
        return Some(f(y, ys as usize, i.width(), i.height(), false));
    }
    None
}

struct BrowserViewer {
    child: std::process::Child,
    dump: PathBuf,
}

fn interop_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("interop")
}

fn start_browser_viewer(
    a: &Args,
    keys: Option<&Vec<(String, u32, Vec<u8>)>>,
    _publisher: &str,
) -> Result<BrowserViewer, String> {
    let dump = a.dump.join("browser");
    let _ = std::fs::remove_dir_all(&dump);
    std::fs::create_dir_all(&dump).map_err(|e| e.to_string())?;
    let mut cmd = std::process::Command::new("node");
    cmd.arg(interop_dir().join("stream-view.mjs"))
        .args(["--url", &a.url])
        .args(["--token", &token(a, "harness-viewer-browser", &[])?])
        .args(["--seconds", &(a.seconds + 4).to_string()])
        .args(["--dump", dump.to_str().unwrap_or_default()])
        .args(["--quality-every", &a.quality_every.to_string()]);
    if let Some(c) = &a.chromium {
        cmd.args(["--chromium", c]);
    }
    for (id, index, key) in keys.into_iter().flatten() {
        cmd.args(["--e2ee-key", &format!("{id}:{index}:{}", hex(key))]);
    }
    if keys.is_some() && keys.is_some_and(|k| k.is_empty()) {
        cmd.arg("--e2ee");
    }
    cmd.stdout(std::process::Stdio::piped());
    let child = cmd.spawn().map_err(|e| format!("node: {e}"))?;
    // Give the page time to join before the stream starts.
    std::thread::sleep(Duration::from_millis(2500));
    Ok(BrowserViewer { child, dump })
}

/// Waits for the browser viewer and reads its frames and sampled luma.
fn finish_browser(b: BrowserViewer) -> Result<(Seen, serde_json::Value), String> {
    let out = b.child.wait_with_output().map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text
        .lines()
        .rev()
        .find(|l| l.starts_with('{'))
        .ok_or("the browser viewer printed no result")?;
    let v: serde_json::Value = serde_json::from_str(line).map_err(|e| e.to_string())?;
    let mut seen = Seen {
        codec: v["codec"].as_str().unwrap_or_default().to_string(),
        unstamped: v["unstamped"].as_u64().unwrap_or(0),
        ..Seen::default()
    };
    for f in v["frames"].as_array().into_iter().flatten() {
        let f = f.as_array().cloned().unwrap_or_default();
        let g = |i: usize| f.get(i).and_then(|x| x.as_f64()).unwrap_or(0.0);
        seen.frames
            .push((g(0) as u32, g(1) as i64, g(2) as u32, g(3) as u32));
        if f.len() > 4 {
            seen.arrivals.push(g(4) as u64);
        }
    }
    for entry in std::fs::read_dir(&b.dump)
        .map_err(|e| e.to_string())?
        .flatten()
    {
        let name = entry.file_name().to_string_lossy().to_string();
        // <frame>_<w>x<h>.y
        let Some((n, size)) = name.trim_end_matches(".y").split_once('_') else {
            continue;
        };
        let Some((w, h)) = size.split_once('x') else {
            continue;
        };
        let (Ok(n), Ok(w), Ok(h)) = (n.parse(), w.parse(), h.parse()) else {
            continue;
        };
        if let Ok(bytes) = std::fs::read(entry.path()) {
            seen.samples.push((n, w, h, bytes));
        }
    }
    let _ = std::fs::remove_dir_all(&b.dump);
    Ok((seen, v["webrtc"].clone()))
}

/// The old path: Chromium captures a stamped canvas and publishes it with the webview's screen
/// share settings (H.264, one layer, the preset's bitrate); a second Chromium page and the
/// native viewer watch.
fn run_browser_publish(a: &Args, rt: &tokio::runtime::Runtime, key: &[u8]) -> Result<(), String> {
    let publisher = "harness-web";
    let keys = a
        .e2ee
        .then(|| vec![(publisher.to_string(), 0u32, key.to_vec())]);
    let native = if a.native_viewer {
        Some(start_native_viewer(a, rt, keys.clone())?)
    } else {
        None
    };
    let browser = if a.browser {
        Some(start_browser_viewer(a, keys.as_ref(), publisher)?)
    } else {
        None
    };
    let mut cmd = std::process::Command::new("node");
    cmd.arg(interop_dir().join("stream-view.mjs"))
        .arg("--publish")
        .args(["--url", &a.url])
        .args([
            "--token",
            &token(a, publisher, &["screen_share", "screen_share_audio"])?,
        ])
        .args(["--seconds", &a.seconds.to_string()])
        .args(["--size", &format!("{}x{}@{}", a.size.0, a.size.1, a.size.2)])
        .args(["--bitrate", &a.bitrate_kbps.unwrap_or(12_000).to_string()]);
    if let Some(c) = &a.chromium {
        cmd.args(["--chromium", c]);
    }
    if let Some(keys) = &keys {
        for (id, index, key) in keys {
            cmd.args(["--e2ee-key", &format!("{id}:{index}:{}", hex(key))]);
        }
    }
    let out = cmd.output().map_err(|e| format!("node: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout);
    let published: serde_json::Value = text
        .lines()
        .rev()
        .find(|l| l.starts_with('{'))
        .and_then(|l| serde_json::from_str(l).ok())
        .unwrap_or_default();
    let native_seen = native.map(|n| finish_native(rt, n).0);
    let browser_seen = match browser {
        Some(b) => Some(finish_browser(b)?),
        None => None,
    };
    let last = published["framesDrawn"]
        .as_u64()
        .unwrap_or(0)
        .saturating_sub(1) as u32;
    let secs = a.seconds as f64;
    let capture = (0, 0);
    println!(
        "{}",
        json!({
            "label": a.label,
            "path": "webview (Chromium getDisplayMedia stand-in: canvas capture)",
            "e2ee": a.e2ee,
            "capture": format!("{}x{}@{}", a.size.0, a.size.1, a.size.2),
            "publisher": published,
            "native": native_seen.as_ref().map(|s| summarize(s, 0, last, capture, secs, a.size.2)),
            "browser": browser_seen.as_ref().map(|(s, extra)| {
                let mut v = summarize(s, 0, last, capture, secs, a.size.2);
                v["webrtc"] = extra.clone();
                v
            }),
        })
    );
    let _ = std::fs::remove_dir_all(&a.dump);
    Ok(())
}

/// The synthetic source's stamp (`flux_stream::synthetic::stamp`), and reading it back.
mod stamp {
    pub use flux_stream::synthetic::stamp::*;

    pub fn decode(cells: &[bool; CELLS]) -> Option<(u32, u64)> {
        if !cells[0] || cells[1] || cells[82] || !cells[83] {
            return None;
        }
        let mut data: u128 = 0;
        for c in &cells[2..74] {
            data = (data << 1) | *c as u128;
        }
        let mut crc = 0u8;
        for c in &cells[74..82] {
            crc = (crc << 1) | *c as u8;
        }
        let bytes: Vec<u8> = (0..9).rev().map(|i| (data >> (i * 8)) as u8).collect();
        if crc8(&bytes) != crc {
            return None;
        }
        Some((
            (data >> TIME_BITS) as u32,
            (data as u64) & ((1u64 << TIME_BITS) - 1),
        ))
    }

    /// Reads a stamp back from a luma plane (any size the frame was scaled to).
    pub fn read(y: &[u8], y_stride: usize, width: u32, height: u32) -> Option<(u32, u64)> {
        let mut cells = [false; CELLS];
        for row in 0..ROWS {
            let (y0, y1) = cell_y(height, row);
            let (sy0, sy1) = (y0 + (y1 - y0) / 4, y1 - (y1 - y0) / 4);
            for col in 0..COLS {
                let (x0, x1) = cell_x(width, col);
                let (sx0, sx1) = (x0 + (x1 - x0) / 4, x1 - (x1 - x0) / 4);
                let (mut sum, mut n) = (0u32, 0u32);
                for line in sy0..sy1.max(sy0 + 1) {
                    let start = line * y_stride + sx0;
                    let end = line * y_stride + sx1.max(sx0 + 1);
                    let px = y.get(start..end)?;
                    sum += px.iter().map(|v| *v as u32).sum::<u32>();
                    n += px.len() as u32;
                }
                cells[(row * COLS + col) as usize] = sum / n.max(1) > 125;
            }
        }
        decode(&cells)
    }

    /// The capture time in full from its 40-bit stamp, given a clock reading taken after it.
    pub fn unwrap_time(stamp_us: u64, now_us: u64) -> u64 {
        let m = 1u64 << TIME_BITS;
        now_us - (now_us.wrapping_sub(stamp_us) % m)
    }
}

/// PSNR (dB) and SSIM of `got` against `want` (8-bit luma, same size, rows `width` apart),
/// over rows `from_row..height` (the stamp band above is left out). SSIM on 8x8 blocks with
/// the usual constants.
fn luma_quality(
    want: &[u8],
    got: &[u8],
    width: usize,
    height: usize,
    from_row: usize,
) -> (f64, f64) {
    let mut se = 0f64;
    let mut n = 0u64;
    for r in from_row..height {
        for c in 0..width {
            let d = want[r * width + c] as f64 - got[r * width + c] as f64;
            se += d * d;
            n += 1;
        }
    }
    let mse = se / n.max(1) as f64;
    let psnr = if mse <= 1e-10 {
        99.0
    } else {
        10.0 * (255.0f64 * 255.0 / mse).log10()
    };
    let (c1, c2) = ((0.01f64 * 255.0).powi(2), (0.03f64 * 255.0).powi(2));
    let mut ssim_sum = 0f64;
    let mut blocks = 0u64;
    let start = from_row.div_ceil(8) * 8;
    for by in (start..height.saturating_sub(7)).step_by(8) {
        for bx in (0..width.saturating_sub(7)).step_by(8) {
            let (mut sa, mut sb, mut saa, mut sbb, mut sab) = (0f64, 0f64, 0f64, 0f64, 0f64);
            for r in 0..8 {
                for c in 0..8 {
                    let a = want[(by + r) * width + bx + c] as f64;
                    let b = got[(by + r) * width + bx + c] as f64;
                    sa += a;
                    sb += b;
                    saa += a * a;
                    sbb += b * b;
                    sab += a * b;
                }
            }
            let k = 64.0;
            let (ma, mb) = (sa / k, sb / k);
            let (va, vb, cov) = (saa / k - ma * ma, sbb / k - mb * mb, sab / k - ma * mb);
            ssim_sum += ((2.0 * ma * mb + c1) * (2.0 * cov + c2))
                / ((ma * ma + mb * mb + c1) * (va + vb + c2));
            blocks += 1;
        }
    }
    (psnr, ssim_sum / blocks.max(1) as f64)
}
