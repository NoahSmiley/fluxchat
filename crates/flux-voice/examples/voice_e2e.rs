//! Headless end-to-end check of the native voice path.
//!
//! Two native clients join a room on a LiveKit server: A's "microphone" plays
//! WAV clips through the full capture chain (AEC3, the noise model, AGC2) and
//! publishes them; B receives, mixes and plays them into a recording
//! "speaker". Both devices are simulated threads paced like real ones, so the
//! whole pipeline (device rings, resamplers, drift control, LiveKit, Opus,
//! NetEq, playout) runs in real time. Reports mouth-to-ear latency, glitches
//! and DNSMOS of what B heard against the clip and against what A sent.
//!
//! ```text
//! livekit-server --config <yaml with port 7890>      # a local, throwaway SFU
//! FLUX_AUDIO_MODELS_DIR=~/projects/fluxchat-testdata/models \
//! cargo run --release -p flux-voice --example voice_e2e -- \
//!     --url ws://127.0.0.1:7890 --key KEY --secret SECRET \
//!     --clips ~/projects/fluxchat-testdata/dns5/V5_dev_testset/Track1_Headset/noisy \
//!     --dnsmos ~/projects/fluxchat-testdata/dnsmos --out /tmp/e2e
//! ```
//!
//! A runs the app's default noise model (DPDFNet-2, whose weights come from
//! `$FLUX_AUDIO_MODELS_DIR`) unless `--model` says otherwise. B's microphone
//! is silent, so its capture chain runs without a noise model (`--b-model`)
//! to keep the shared machine's load realistic. `--gating` turns on A's
//! voice gating and measures what the gate kept of the speech, and the
//! report always shows what A's Opus stream negotiated (mono, FEC, DTX,
//! RED) and how many packets it sent in two seconds of silence.
//!
//! The network scenarios lose or delay real RTP: the harness sets
//! `FLUX_NET_SIM=1`, which puts webrtc-sys's test network simulator into
//! libwebrtc's socket path (random or Gilbert-Elliott loss and late
//! delivery of incoming RTP, loss of outgoing RTP). Their report adds what
//! the network did, the DSCP marking the sockets got, how many of A's
//! voiced Opus packets carried in-band FEC, NetEq's postponed resumes and
//! the NACKs both ways. `--scenario` takes a comma-separated list, and
//! `--legacy` runs with libwebrtc's own behaviour (no FEC floor, NetEq
//! resuming at half its target, remote audio on libwebrtc's 10 ms timer,
//! no NACK offered for the microphone) for before/after comparisons.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use flux_audio::analysis::{estimate_delay, percentile};
use flux_audio::dsp::resample::{resample_f32, ResampyFilter};
use flux_audio::wav;
use flux_voice::sim::{SimBackend, SimConfig};
use flux_voice::{
    ClientConfig, JoinRequest, PlayoutConfig, ReceiveJitter, ReceiveStats, SendStats,
    TransportTuning, VoiceClient, VoiceEvent, VoiceSettings, VoiceStats,
};
use livekit_api::access_token::{AccessToken, VideoGrants};
use parking_lot::Mutex;
use webrtc_sys::flux::LossModel;

const RATE: usize = 48_000;

struct Args {
    url: String,
    key: String,
    secret: String,
    clips: Vec<PathBuf>,
    count: usize,
    dnsmos: Option<PathBuf>,
    model: String,
    b_model: String,
    bitrate: u32,
    out: Option<PathBuf>,
    scenario: Option<String>,
    gating: bool,
    /// libwebrtc's defaults: no FEC floor, NetEq's own resume rule, remote
    /// audio on its 10 ms timer (the "before" of each comparison).
    legacy: bool,
    /// NetEq delay manager settings (`WebRTC-Audio-NetEqDelayManagerConfig`).
    neteq_delay: Option<String>,
    /// NetEq's resume share alone (percent of its target).
    resume_percent: Option<u32>,
}

fn parse_args() -> Result<Args, String> {
    let mut a = Args {
        url: "ws://127.0.0.1:7890".into(),
        key: "fluxdevkey".into(),
        secret: "fluxdevsecret_that_is_at_least_32chars_long".into(),
        clips: Vec::new(),
        count: 8,
        dnsmos: None,
        model: flux_audio::engine::default_model().id().into(),
        b_model: "off".into(),
        bitrate: 256_000,
        out: None,
        scenario: None,
        gating: false,
        legacy: false,
        neteq_delay: None,
        resume_percent: None,
    };
    let mut it = std::env::args().skip(1);
    while let Some(flag) = it.next() {
        let mut val = || it.next().ok_or(format!("{flag} needs a value"));
        match flag.as_str() {
            "--url" => a.url = val()?,
            "--key" => a.key = val()?,
            "--secret" => a.secret = val()?,
            "--clips" => a.clips.push(val()?.into()),
            "--count" => a.count = val()?.parse().map_err(|e| format!("{e}"))?,
            "--dnsmos" => a.dnsmos = Some(val()?.into()),
            "--model" => a.model = val()?,
            "--b-model" => a.b_model = val()?,
            "--bitrate" => a.bitrate = val()?.parse().map_err(|e| format!("{e}"))?,
            "--out" => a.out = Some(val()?.into()),
            "--scenario" => a.scenario = Some(val()?),
            "--gating" => a.gating = true,
            "--legacy" => a.legacy = true,
            "--neteq-delay" => a.neteq_delay = Some(val()?),
            "--resume-percent" => {
                a.resume_percent = Some(val()?.parse().map_err(|e| format!("{e}"))?)
            }
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(a)
}

fn token(args: &Args, room: &str, identity: &str, name: &str) -> String {
    AccessToken::with_api_key(&args.key, &args.secret)
        .with_identity(identity)
        .with_name(name)
        .with_grants(VideoGrants {
            room_join: true,
            room: room.into(),
            can_publish: true,
            can_subscribe: true,
            can_update_own_metadata: true,
            ..Default::default()
        })
        .to_jwt()
        .expect("token")
}

fn collect_clips(args: &Args) -> Result<Vec<(String, Vec<f32>)>, String> {
    let mut files = Vec::new();
    for p in &args.clips {
        if p.is_dir() {
            let mut v: Vec<PathBuf> = std::fs::read_dir(p)
                .map_err(|e| format!("{}: {e}", p.display()))?
                .filter_map(|e| e.ok().map(|e| e.path()))
                .filter(|p| p.extension().is_some_and(|x| x == "wav"))
                .collect();
            v.sort();
            files.extend(v);
        } else {
            files.push(p.clone());
        }
    }
    if files.is_empty() {
        return Err("no clips (--clips <dir|wav>)".into());
    }
    // Spread the selection over the set (different speakers and noises).
    let step = (files.len() / args.count.max(1)).max(1);
    files
        .iter()
        .step_by(step)
        .take(args.count)
        .map(|f| {
            let name = f.file_stem().unwrap().to_string_lossy().into_owned();
            wav::read_mono_48k(f)
                .map(|x| (name, x))
                .map_err(|e| format!("{}: {e}", f.display()))
        })
        .collect()
}

struct Scenario {
    name: &'static str,
    a: SimConfig,
    b: SimConfig,
    /// Late decoded blocks on B (a busy scheduler between libwebrtc's
    /// timer and the playout). Only the timer-driven path has that gap.
    jitter: Option<ReceiveJitter>,
    /// What the network does to incoming RTP (both clients).
    loss: LossModel,
    /// Late delivery: probability per packet, and the hold-back range.
    late: (f32, u32, u32),
    /// Random loss of outgoing RTP (A's microphone on its way to the SFU).
    uplink: f32,
}

fn mic48() -> SimConfig {
    SimConfig {
        input_rate: 48_000,
        input_channels: 1,
        block_ms: 10.0,
        ..SimConfig::default()
    }
}

fn speaker48(block_ms: f32) -> SimConfig {
    SimConfig {
        output_rate: 48_000,
        output_channels: 2,
        block_ms,
        ..SimConfig::default()
    }
}

fn network(name: &'static str, loss: LossModel, late: (f32, u32, u32)) -> Scenario {
    Scenario {
        name,
        a: mic48(),
        b: speaker48(10.0),
        jitter: None,
        loss,
        late,
        uplink: 0.0,
    }
}

fn scenarios() -> Vec<Scenario> {
    vec![
        network("48k", LossModel::None, (0.0, 0, 0)),
        // A speaker that takes 20 ms per callback (USB and Bluetooth
        // devices, Windows shared mode).
        Scenario {
            name: "48k-20ms",
            a: mic48(),
            b: speaker48(20.0),
            jitter: None,
            loss: LossModel::None,
            late: (0.0, 0, 0),
            uplink: 0.0,
        },
        // Decoded audio arriving late: 3 % of the 10 ms blocks held back
        // 5-30 ms on their way from libwebrtc to the playout (later ones
        // queue behind), as a loaded scheduler does to the timer and the
        // receive tasks. Pulled on the device clock there is no such step.
        Scenario {
            name: "48k-jitter",
            a: mic48(),
            b: speaker48(10.0),
            jitter: Some(ReceiveJitter {
                probability: 0.03,
                min_ms: 5,
                max_ms: 30,
                seed: 0x5eed,
            }),
            loss: LossModel::None,
            late: (0.0, 0, 0),
            uplink: 0.0,
        },
        // Odd device formats and clocks: 44.1 kHz stereo mic running slow,
        // 44.1 kHz speaker running fast with CoreAudio-sized buffers.
        Scenario {
            name: "44k1-skewed",
            a: SimConfig {
                input_rate: 44_100,
                input_channels: 2,
                block_ms: 10.0,
                input_skew_ppm: -120.0,
                ..SimConfig::default()
            },
            b: SimConfig {
                output_rate: 44_100,
                output_channels: 2,
                block_ms: 512.0 / 44.1,
                output_skew_ppm: 180.0,
                ..SimConfig::default()
            },
            jitter: None,
            loss: LossModel::None,
            late: (0.0, 0, 0),
            uplink: 0.0,
        },
        // Packet loss on the way in (random, then bursty: Gilbert-Elliott
        // with a mean burst of 4 packets and 10 % loss overall).
        network("48k-loss5", LossModel::Random(0.05), (0.0, 0, 0)),
        network("48k-loss15", LossModel::Random(0.15), (0.0, 0, 0)),
        network("48k-loss30", LossModel::Random(0.30), (0.0, 0, 0)),
        network(
            "48k-burst",
            LossModel::GilbertElliott { p: 0.028, r: 0.25 },
            (0.0, 0, 0),
        ),
        // Network jitter: 3 % of packets held back 5-60 ms, later ones
        // queued behind them.
        network("48k-netjitter", LossModel::None, (0.03, 5, 60)),
        // Loss between A and the server instead: recovered by A's FEC and
        // by the server NACKing A.
        Scenario {
            uplink: 0.15,
            ..network("48k-uplink15", LossModel::None, (0.0, 0, 0))
        },
    ]
}

#[derive(Default)]
struct Scores {
    ovrl: Vec<f64>,
    sig: Vec<f64>,
    bak: Vec<f64>,
    p808: Vec<f64>,
}

impl Scores {
    fn add(&mut self, s: &flux_audio::dnsmos::DnsmosScore) {
        self.ovrl.push(s.ovrl);
        self.sig.push(s.sig);
        self.bak.push(s.bak);
        if let Some(p) = s.p808 {
            self.p808.push(p);
        }
    }
    fn mean(v: &[f64]) -> f64 {
        v.iter().sum::<f64>() / v.len().max(1) as f64
    }
    fn line(&self) -> String {
        format!(
            "OVRL {:.3}  SIG {:.3}  BAK {:.3}  P808 {:.3}",
            Self::mean(&self.ovrl),
            Self::mean(&self.sig),
            Self::mean(&self.bak),
            Self::mean(&self.p808)
        )
    }
}

fn wait_for(what: &str, timeout: Duration, mut ok: impl FnMut() -> bool) -> Result<(), String> {
    let t0 = Instant::now();
    while !ok() {
        if t0.elapsed() > timeout {
            return Err(format!("timed out waiting for {what}"));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(())
}

struct Run {
    signal: Vec<f32>,
    offsets: Vec<(usize, usize)>,
    sent: Vec<f32>,
    /// A's processed microphone before the gate, and the gate's verdict on
    /// each 10 ms frame (1 sent, 2 sent as pre-roll, 0 silenced).
    ungated: Vec<f32>,
    verdicts: Vec<f32>,
    send_a: SendStats,
    /// Packets A sent during 2 s of silence after the clips.
    silence_packets: u64,
    opus: webrtc_sys::flux::OpusStats,
    net: webrtc_sys::flux::NetStats,
    postponed: u64,
    received: Vec<f32>,
    rec_offset: i64,
    stats_a: VoiceStats,
    stats_b: VoiceStats,
    receive_b: ReceiveStats,
    b_saw_a: bool,
    a_speaking_spans: usize,
    timeline: Vec<String>,
}

fn run_scenario(
    args: &Args,
    sc: &Scenario,
    clips: &[(String, Vec<f32>)],
    rt: &tokio::runtime::Runtime,
) -> Result<Run, String> {
    // 1.5 s of silence, then each clip followed by 0.5 s of silence.
    let mut signal = vec![0.0f32; RATE * 3 / 2];
    let mut offsets = Vec::new();
    for (_, c) in clips {
        offsets.push((signal.len(), c.len()));
        signal.extend_from_slice(c);
        signal.extend(std::iter::repeat_n(0.0, RATE / 2));
    }
    let mic_signal = if sc.a.input_rate as usize == RATE {
        signal.clone()
    } else {
        resample_f32(
            &signal,
            RATE as u32,
            sc.a.input_rate,
            ResampyFilter::KaiserFast,
        )
    };

    webrtc_sys::flux::net_sim_configure(sc.loss, sc.late.0, (sc.late.1, sc.late.2), 0x0f1e2d3c);
    webrtc_sys::flux::net_sim_uplink_loss(sc.uplink);
    let net_before = webrtc_sys::flux::net_stats();
    let sim_a = SimBackend::new(sc.a);
    let sim_b = SimBackend::new(sc.b);
    let b_events: Arc<Mutex<Vec<VoiceEvent>>> = Arc::default();
    let settings = |model: &str, gating: bool| VoiceSettings {
        noise_model: model.into(),
        noise_model_manual: true,
        voice_gating: gating,
        ..VoiceSettings::default()
    };
    let ns_options = flux_audio::ns::NsOptions::default();
    let mut a = VoiceClient::new(ClientConfig {
        backend: Arc::new(sim_a.clone()),
        settings: settings(&args.model, args.gating),
        ns_options: ns_options.clone(),
        playout: PlayoutConfig::default(),
        events: Arc::new(|_| {}),
    })
    .map_err(|e| e.to_string())?;
    let mut b = VoiceClient::new(ClientConfig {
        backend: Arc::new(sim_b.clone()),
        settings: settings(&args.b_model, false),
        ns_options,
        playout: PlayoutConfig {
            receive_jitter: sc.jitter,
            ..PlayoutConfig::default()
        },
        events: {
            let ev = b_events.clone();
            Arc::new(move |e| ev.lock().push(e))
        },
    })
    .map_err(|e| e.to_string())?;

    let room = format!(
        "e2e-{}-{}",
        sc.name,
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis()
    );
    let join = |identity: &str, name: &str| JoinRequest {
        url: args.url.clone(),
        token: token(args, &room, identity, name),
        bitrate: args.bitrate,
        dtx: false,
        muted: false,
        deafened: false,
        volumes: Default::default(),
    };
    // Calls are end-to-end encrypted: both hold both frame keys (fixed
    // ones; the app's come from the call's MLS group) and send at index 0.
    for client in [&a, &b] {
        for (identity, byte) in [("e2e-a", 0xa1u8), ("e2e-b", 0xb2)] {
            rt.block_on(client.set_e2ee_key(identity.into(), 0, vec![byte; 32]))
                .map_err(|e| e.to_string())?;
        }
        client.set_send_key_index(0).map_err(|e| e.to_string())?;
    }
    let info_b = rt
        .block_on(b.join(join("e2e-b", "Bea")))
        .map_err(|e| format!("B join: {e}"))?;
    let info_a = rt
        .block_on(a.join(join("e2e-a", "Ari")))
        .map_err(|e| format!("A join: {e}"))?;
    eprintln!(
        "[{}] joined {room} as {} and {}",
        sc.name, info_a.identity, info_b.identity
    );
    wait_for("both subscriptions", Duration::from_secs(15), || {
        a.stats().remote_tracks >= 1 && b.stats().remote_tracks >= 1
    })?;

    let (tap_tx, mut tap_rx) = rtrb::RingBuffer::new(signal.len() + RATE * 10);
    rt.block_on(a.set_send_tap(Some(tap_tx)))
        .map_err(|e| e.to_string())?;
    let (ungated_tx, mut ungated_rx) = rtrb::RingBuffer::new(signal.len() + RATE * 10);
    let (verdict_tx, mut verdict_rx) = rtrb::RingBuffer::new(signal.len() / 480 + 2000);
    rt.block_on(a.set_ungated_tap(ungated_tx, verdict_tx))
        .map_err(|e| e.to_string())?;
    // Let NetEq, AEC3 and the playout settle.
    std::thread::sleep(Duration::from_millis(1500));
    let opus_before = webrtc_sys::flux::opus_stats();
    let postponed_before = webrtc_sys::flux::neteq_postponed();
    sim_b.start_recording();
    std::thread::sleep(Duration::from_millis(200));
    sim_a.play_into_mic(mic_signal);
    let seconds = signal.len() as f64 / RATE as f64;
    eprintln!("[{}] playing {seconds:.1} s of clips", sc.name);
    let mut timeline = Vec::new();
    let t0 = Instant::now();
    let mut next_sample = t0;
    wait_for(
        "the clips to play",
        Duration::from_secs_f64(seconds + 30.0),
        || {
            if Instant::now() >= next_sample {
                next_sample += Duration::from_secs(2);
                let s = b.stats();
                timeline.push(format!(
                    "{:>4.0}s buf {:>5.1} ms (target {:>4.1}) drift {:>5} ppm shortfalls {} concealed {:.0} ms stretched -{:.0}/+{:.0} ms lead {:.1} ms device-short {}",
                    t0.elapsed().as_secs_f64(),
                    s.playout_buffer_ms,
                    s.playout_target_ms,
                    s.drift_ppm,
                    s.playout_underruns,
                    s.playout_concealed_ms,
                    s.playout_trimmed_ms,
                    s.playout_inserted_ms,
                    s.playout_lead_ms,
                    s.device_underruns
                ));
            }
            sim_a.mic_finished()
        },
    )?;
    std::thread::sleep(Duration::from_millis(1500));
    let recording = sim_b.take_recording();
    // Silence on A's microphone: with gating (and so DTX) the stream
    // should all but stop.
    let before = rt.block_on(a.send_stats()).packets_sent;
    std::thread::sleep(Duration::from_secs(2));
    let send_a = rt.block_on(a.send_stats());
    let silence_packets = send_a.packets_sent.saturating_sub(before);
    let opus_after = webrtc_sys::flux::opus_stats();
    let net_after = webrtc_sys::flux::net_stats();
    let opus = webrtc_sys::flux::OpusStats {
        packets: opus_after.packets - opus_before.packets,
        bytes: opus_after.bytes - opus_before.bytes,
        silk_packets: opus_after.silk_packets - opus_before.silk_packets,
        lbrr_packets: opus_after.lbrr_packets - opus_before.lbrr_packets,
        voiced_packets: opus_after.voiced_packets - opus_before.voiced_packets,
        celt_packets: opus_after.celt_packets - opus_before.celt_packets,
        loss_floor: opus_after.loss_floor,
    };
    let net = webrtc_sys::flux::NetStats {
        rtp_in: net_after.rtp_in - net_before.rtp_in,
        rtp_dropped: net_after.rtp_dropped - net_before.rtp_dropped,
        rtp_delayed: net_after.rtp_delayed - net_before.rtp_delayed,
        rtp_out: net_after.rtp_out - net_before.rtp_out,
        rtp_out_dropped: net_after.rtp_out_dropped - net_before.rtp_out_dropped,
        ..net_after
    };
    let postponed = webrtc_sys::flux::neteq_postponed() - postponed_before;
    webrtc_sys::flux::net_sim_configure(LossModel::None, 0.0, (0, 0), 1);
    webrtc_sys::flux::net_sim_uplink_loss(0.0);
    let mic_started = sim_a.mic_started().ok_or("mic never started")?;
    let receive_b = rt.block_on(b.receive_stats());
    let stats_a = a.stats();
    let stats_b = b.stats();
    rt.block_on(a.leave());
    rt.block_on(b.leave());
    a.shutdown();
    b.shutdown();

    let drain = |rx: &mut rtrb::Consumer<f32>| {
        let mut v = Vec::new();
        while let Ok(chunk) = rx.read_chunk(rx.slots()) {
            if chunk.is_empty() {
                break;
            }
            let (x, y) = chunk.as_slices();
            v.extend_from_slice(x);
            v.extend_from_slice(y);
            chunk.commit_all();
        }
        v
    };
    let sent = drain(&mut tap_rx);
    let ungated = drain(&mut ungated_rx);
    let verdicts = drain(&mut verdict_rx);
    let received = if recording.rate as usize == RATE {
        recording.samples
    } else {
        resample_f32(
            &recording.samples,
            recording.rate,
            RATE as u32,
            ResampyFilter::KaiserFast,
        )
    };
    let started = recording.started.ok_or("speaker never rendered")?;
    let rec_offset = if mic_started >= started {
        ((mic_started - started).as_secs_f64() * RATE as f64) as i64
    } else {
        -(((started - mic_started).as_secs_f64() * RATE as f64) as i64)
    };

    let events = b_events.lock();
    let b_saw_a = events.iter().any(|e| match e {
        VoiceEvent::Participants { participants } => participants
            .iter()
            .any(|p| p.identity == "e2e-a" && p.name == "Ari"),
        _ => false,
    });
    let mut a_speaking_spans = 0;
    let mut speaking = false;
    for e in events.iter() {
        if let VoiceEvent::Speaking { identities } = e {
            let now = identities.iter().any(|i| i == "e2e-a");
            if now && !speaking {
                a_speaking_spans += 1;
            }
            speaking = now;
        }
    }
    Ok(Run {
        signal,
        offsets,
        sent,
        ungated,
        verdicts,
        send_a,
        silence_packets,
        opus,
        net,
        postponed,
        received,
        rec_offset,
        stats_a,
        stats_b,
        receive_b,
        b_saw_a,
        a_speaking_spans,
        timeline,
    })
}

struct GateReport {
    speech: usize,
    cut: usize,
    saved: usize,
    energy_sent: f64,
    full_preroll: usize,
}

/// What the gate did with speech: frames within 20 dB of the 95th
/// percentile frame level count as speech; the verdicts say whether each
/// went out live (1), as pre-roll (2) or not at all (0).
fn gate_report(ungated: &[f32], verdicts: &[f32]) -> GateReport {
    let level: Vec<f64> = ungated
        .chunks_exact(480)
        .map(|f| f.iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / 480.0)
        .collect();
    let n = level.len().min(verdicts.len());
    let db: Vec<f64> = level[..n]
        .iter()
        .map(|e| 10.0 * (e + 1e-12).log10())
        .collect();
    let threshold = percentile(&db, 95.0) - 20.0;
    let mut r = GateReport {
        speech: 0,
        cut: 0,
        saved: 0,
        energy_sent: 0.0,
        full_preroll: 0,
    };
    let (mut total, mut sent) = (0.0f64, 0.0f64);
    for i in 0..n {
        if db[i] < threshold {
            continue;
        }
        r.speech += 1;
        total += level[i];
        match verdicts[i] as u32 {
            0 => r.cut += 1,
            2 => {
                r.saved += 1;
                sent += level[i];
            }
            _ => sent += level[i],
        }
    }
    r.energy_sent = sent / total.max(1e-12);
    // Openings: runs of pre-roll verdicts; a full one (8 frames) whose
    // first frame is already speech suggests the pre-roll was too short.
    let mut i = 0;
    while i < n {
        if verdicts[i] as u32 == 2 {
            let start = i;
            while i < n && verdicts[i] as u32 == 2 {
                i += 1;
            }
            if i - start >= 8 && db[start] >= threshold {
                r.full_preroll += 1;
            }
        } else {
            i += 1;
        }
    }
    r
}

fn segment(x: &[f32], start: i64, len: usize) -> Vec<f32> {
    (0..len as i64)
        .map(|i| {
            let k = start + i;
            if k >= 0 && (k as usize) < x.len() {
                x[k as usize]
            } else {
                0.0
            }
        })
        .collect()
}

fn main() {
    if let Err(e) = real_main() {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}

fn real_main() -> Result<(), String> {
    // The network simulator sits in libwebrtc's socket path only when this
    // is set before the first connection.
    std::env::set_var("FLUX_NET_SIM", "1");
    let args = parse_args()?;
    if args.legacy {
        flux_voice::set_transport_tuning(TransportTuning {
            opus_loss_floor: 0.0,
            neteq_resume_percent: 50,
            device_clock_pull: false,
            uplink_nack: false,
            neteq_delay_config: "",
        });
    }
    if let Some(percent) = args.resume_percent {
        webrtc_sys::flux::set_neteq_resume_percent(percent);
    }
    if let Some(cfg) = &args.neteq_delay {
        webrtc_sys::flux::set_neteq_delay_config(cfg);
    }
    let clips = collect_clips(&args)?;
    let dnsmos = match &args.dnsmos {
        Some(d) => Some(flux_audio::dnsmos::Dnsmos::load(d, false)?),
        None => None,
    };
    let score = |x: &[f32]| -> Option<flux_audio::dnsmos::DnsmosScore> {
        let d = dnsmos.as_ref()?;
        let v: Vec<f64> = x.iter().map(|&s| s as f64).collect();
        d.score(&v, RATE as u32).ok()
    };
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;

    let mut report = String::new();
    let mut ref_scores = Scores::default();
    let mut ref_done = false;
    for sc in scenarios() {
        if args
            .scenario
            .as_deref()
            .is_some_and(|s| !s.split(',').any(|n| n == sc.name))
        {
            continue;
        }
        let run = run_scenario(&args, &sc, &clips, &rt)?;
        let algorithmic_ms = run.stats_a.capture_latency_ms;

        // A's chain: mic signal to the frames it processed (before the
        // gate; with gating the sent stream gains pre-roll frames and is
        // aligned clip by clip below).
        let chain = if args.gating {
            estimate_delay(&run.signal, &run.ungated, RATE * 4)
        } else {
            estimate_delay(&run.signal, &run.sent, RATE * 4)
        };
        let gate = gate_report(&run.ungated, &run.verdicts);
        // Mouth to ear, per clip (the drift loop warps time slightly).
        let mut lags = Vec::new();
        let mut sent_scores = Scores::default();
        let mut recv_scores = Scores::default();
        let mut correlations = Vec::new();
        let mut received_aligned = vec![0.0f32; run.signal.len()];
        let mut sent_aligned = vec![0.0f32; run.signal.len()];
        for (k, &(off, len)) in run.offsets.iter().enumerate() {
            let clip = &run.signal[off..off + len];
            // sent[n] carries the processed signal[n - chain.lag]: aligned
            // with the clip, the capture chain's own latency taken out.
            let sent = if args.gating {
                // Each opening of the gate moves the sent stream up to
                // 80 ms (the pre-roll) ahead: find this clip in it.
                let ungated = segment(&run.ungated, off as i64 + chain.lag as i64, len);
                let from = off as i64 + chain.lag as i64;
                let window = segment(&run.sent, from, len + RATE * 2);
                let d = estimate_delay(&ungated, &window, RATE * 2);
                segment(&run.sent, from + d.lag as i64, len)
            } else {
                segment(&run.sent, off as i64 + chain.lag as i64, len)
            };
            // Map to real time with the simulated clocks' true rates: the mic
            // takes signal sample `off` at mic_started + off / (48k (1 + sa)),
            // and recording sample j was played at started + j / (48k (1 + sb)).
            let sa = sc.a.input_skew_ppm * 1e-6;
            let sb = sc.b.output_skew_ppm * 1e-6;
            let base = (run.rec_offset as f64 * (1.0 + sb) + off as f64 * (1.0 + sb) / (1.0 + sa))
                .round() as i64;
            // B hears clip sample i at base + latency + i, where latency is
            // mouth to ear (it includes the capture chain). Search 0-600 ms.
            let window = segment(&run.received, base, len + RATE * 6 / 10);
            let d = estimate_delay(&sent, &window, RATE * 6 / 10);
            lags.push(d.lag as f64 * 1000.0 / RATE as f64 / (1.0 + sb));
            correlations.push(d.correlation as f64);
            let heard = segment(&run.received, base + d.lag as i64, len);
            received_aligned[off..off + len].copy_from_slice(&heard);
            sent_aligned[off..off + len].copy_from_slice(&sent);
            if let Some(s) = score(&heard) {
                recv_scores.add(&s);
            }
            if let Some(s) = score(&sent) {
                sent_scores.add(&s);
            }
            if !ref_done {
                if let Some(s) = score(clip) {
                    ref_scores.add(&s);
                }
            }
            eprintln!(
                "[{}] clip {k} ({}): {:.1} ms, corr {:.3}",
                sc.name, clips[k].0, lags[k], d.correlation
            );
        }
        ref_done = true;
        if let Some(out) = &args.out {
            let dir = out.join(sc.name);
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let w = |name: &str, x: &[f32]| wav::write_mono_i16(&dir.join(name), x, RATE as u32);
            w("1-mic.wav", &run.signal).map_err(|e| e.to_string())?;
            w("2-sent-by-a.wav", &sent_aligned).map_err(|e| e.to_string())?;
            w("3-heard-by-b.wav", &received_aligned).map_err(|e| e.to_string())?;
        }

        let sb = &run.stats_b;
        let rb = &run.receive_b;
        let audible_concealed = rb
            .concealed_samples
            .saturating_sub(rb.silent_concealed_samples);
        let lat_med = percentile(&lags, 50.0);
        let _ = writeln_report(
            &mut report,
            &format!(
                "\n== {} (A mic {} Hz x{} {:+} ppm; B speaker {} Hz x{} {:+} ppm, {:.1} ms buffers) ==",
                sc.name,
                sc.a.input_rate,
                sc.a.input_channels,
                sc.a.input_skew_ppm,
                sc.b.output_rate,
                sc.b.output_channels,
                sc.b.output_skew_ppm,
                sc.b.block_ms
            ),
        );
        let lines = [
            format!(
                "model {} ({}), Opus ceiling {} kb/s, {} clips, {:.0} s",
                run.stats_a.model,
                if run.stats_a.switching { "switching" } else { "steady" },
                args.bitrate / 1000,
                clips.len(),
                run.signal.len() as f64 / RATE as f64
            ),
            format!(
                "latency mouth-to-ear: median {:.1} ms (min {:.1}, max {:.1}); of which capture chain {:.1} ms algorithmic, NetEq {:.1} ms, playout buffer ~{:.1} ms; sent/heard correlation {:.3} (A sent vs mic {:.3})",
                lat_med,
                percentile(&lags, 0.0),
                percentile(&lags, 100.0),
                algorithmic_ms,
                run.receive_b.jitter_buffer_ms,
                run.stats_b.playout_buffer_ms,
                correlations.iter().sum::<f64>() / correlations.len().max(1) as f64,
                chain.correlation
            ),
            format!(
                "B playout: shortfalls {} (concealed {:.1} ms), stretched -{:.1}/+{:.1} ms, buffer {:.1} ms (target {:.1}), drift {} ppm, lead {:.1} ms, device-short {}, limiter blocks {}, echo-ref dropped {}",
                sb.playout_underruns,
                sb.playout_concealed_ms,
                sb.playout_trimmed_ms,
                sb.playout_inserted_ms,
                sb.playout_buffer_ms,
                sb.playout_target_ms,
                sb.drift_ppm,
                sb.playout_lead_ms,
                sb.device_underruns,
                sb.limiter_blocks,
                sb.echo_reference_dropped
            ),
            format!(
                "A send: {} '{}'{}, {} ch, {} packets, {:.0} kb/s target; {} packets in 2 s of silence (DTX {})",
                run.send_a.mime_type,
                run.send_a.sdp_fmtp_line,
                if run.send_a.opus_fmtp_line.is_empty() || run.send_a.mime_type.eq_ignore_ascii_case("audio/opus") {
                    String::new()
                } else {
                    format!(" wrapping opus '{}'", run.send_a.opus_fmtp_line)
                },
                run.send_a.channels,
                run.send_a.packets_sent,
                run.send_a.target_bitrate / 1000.0,
                run.silence_packets,
                if run.send_a.opus_fmtp_line.contains("usedtx=1") || run.send_a.sdp_fmtp_line.contains("usedtx=1") { "on" } else { "off" }
            ),
            format!(
                "B NetEq: packets {} lost {}, concealment events {}, audible concealed {} samples ({:.2} ms), jitter buffer {:.1} ms, accel {} / decel {} samples, ring drops {}; NACKs sent {}, retransmissions received {}",
                rb.packets_received,
                rb.packets_lost,
                rb.concealment_events,
                audible_concealed,
                audible_concealed as f64 * 1000.0 / RATE as f64,
                rb.jitter_buffer_ms,
                rb.accelerate_removed_samples,
                rb.decelerate_inserted_samples,
                rb.playout_dropped_samples,
                rb.nack_count,
                rb.retransmitted_packets
            ),
            format!(
                "Transport: {}; network: {} RTP in, {} dropped ({:.1} %), {} held back, {} RTP out, {} dropped; DSCP asked {} (socket {}); Opus: {} packets, {} SILK/hybrid ({} voiced, {} with FEC = {:.0} % of voiced), {} CELT, {:.0} B mean, floor {:.2}; NetEq resumes postponed {}; A got {} NACKs, resent {}",
                if args.legacy { "libwebrtc defaults (timer pull, no FEC floor, resume at 50 %, no uplink NACK)" } else { "device-clock pull, FEC floor, resume at 100 %, uplink NACK" },
                run.net.rtp_in,
                run.net.rtp_dropped,
                run.net.rtp_dropped as f64 * 100.0 / run.net.rtp_in.max(1) as f64,
                run.net.rtp_delayed,
                run.net.rtp_out,
                run.net.rtp_out_dropped,
                run.net.max_dscp,
                run.net.socket_tos,
                run.opus.packets,
                run.opus.silk_packets,
                run.opus.voiced_packets,
                run.opus.lbrr_packets,
                run.opus.lbrr_packets as f64 * 100.0 / run.opus.voiced_packets.max(1) as f64,
                run.opus.celt_packets,
                run.opus.bytes as f64 / run.opus.packets.max(1) as f64,
                run.opus.loss_floor,
                run.postponed,
                run.send_a.nack_count,
                run.send_a.retransmitted_packets
            ),
            format!(
                "A capture: frames sent {}, send failures {}, input overflows {}, engine {:.2} ms/frame (peak {:.2}){}",
                run.stats_a.frames_sent,
                run.stats_a.send_failures,
                run.stats_a.input_overflows,
                run.stats_a.process_ms,
                run.stats_a.process_max_ms,
                run.stats_a
                    .noise_fallback
                    .as_ref()
                    .map(|f| format!("; fallback: {f}"))
                    .unwrap_or_default()
            ),
            format!(
                "B saw A in its participant list: {}; A speaking spans seen by B: {}",
                run.b_saw_a, run.a_speaking_spans
            ),
            if args.gating {
                format!(
                    "A gate: opened {} times, {} pre-roll frames; of {} speech frames (within 20 dB of the 95th-percentile level) {} cut ({:.2} %), {} saved by the pre-roll ({:.2} %); speech energy sent {:.2} %; openings whose oldest pre-roll frame already held speech: {}",
                    run.stats_a.gate_openings,
                    run.stats_a.preroll_frames,
                    gate.speech,
                    gate.cut,
                    gate.cut as f64 * 100.0 / gate.speech.max(1) as f64,
                    gate.saved,
                    gate.saved as f64 * 100.0 / gate.speech.max(1) as f64,
                    gate.energy_sent * 100.0,
                    gate.full_preroll
                )
            } else {
                "A gate: off".to_string()
            },
        ];
        for l in lines {
            let _ = writeln_report(&mut report, &l);
        }
        let _ = writeln_report(&mut report, "B playout timeline (every 2 s):");
        for l in &run.timeline {
            let _ = writeln_report(&mut report, &format!("  {l}"));
        }
        if dnsmos.is_some() {
            let _ = writeln_report(
                &mut report,
                &format!("DNSMOS clip (unprocessed): {}", ref_scores.line()),
            );
            let _ = writeln_report(
                &mut report,
                &format!("DNSMOS sent by A:          {}", sent_scores.line()),
            );
            let _ = writeln_report(
                &mut report,
                &format!("DNSMOS heard by B:         {}", recv_scores.line()),
            );
        }
    }
    println!("{report}");
    if let Some(out) = &args.out {
        std::fs::write(out.join("report.txt"), &report).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn writeln_report(report: &mut String, line: &str) -> std::fmt::Result {
    use std::fmt::Write;
    eprintln!("{line}");
    writeln!(report, "{line}")
}
