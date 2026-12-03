//! Windows capture and hardware-encode check for flux-stream (docs/STREAMING.md, "Windows").
//!
//! Lists what can be captured and what the GPU encodes, then captures a monitor (or window) for
//! a few seconds per codec, encoding with each available codec in turn; writes every bitstream to
//! a file and prints the capture rate, encode time (mean / max), present-to-encoded latency and
//! every drop, so the numbers can be compared with the targets in docs/STREAMING.md.
//!
//! Run it on the Windows PC, from the repository root (Rust from rustup with the MSVC toolchain
//! and the "Desktop development with C++" build tools):
//!
//! ```text
//! cargo run --release -p flux-stream --example win_capture_encode
//! cargo run --release -p flux-stream --example win_capture_encode -- --seconds 20 --display 2
//! cargo run --release -p flux-stream --example win_capture_encode -- --max 1920x1080 --fps 60 --audio
//! cargo run --release -p flux-stream --example win_capture_encode -- --backend mf --codec hevc
//! ```
//!
//! Or build it on a Mac with cargo-xwin and copy the .exe over (no Rust needed on the PC):
//!
//! ```text
//! cargo xwin build --release --target x86_64-pc-windows-msvc -p flux-stream --example win_capture_encode
//! # -> target/x86_64-pc-windows-msvc/release/examples/win_capture_encode.exe
//! ```
//!
//! While it runs, keep the screen moving (play a video, drag a window) so there are new frames;
//! a still screen only produces the 5 Hz zero-hertz repeats.
//!
//! Options:
//!   --seconds N        capture time per codec (default 10)
//!   --display N        the Nth display in the list (default 1)
//!   --window N         the Nth window in the list instead of a display
//!   --fps N            frame rate cap (default: the display's refresh rate)
//!   --max WxH          scale down to fit (default: native size)
//!   --mbps N           bitrate (default from the quality table: 6 / 12 / 20 / 30 / 40 Mbps)
//!   --codec C          h264, hevc or av1 (default: every codec the GPU encodes)
//!   --backend B        auto, nvenc or mf (default auto: NVENC on NVIDIA, else Media Foundation)
//!   --detail           detail mode (text) instead of motion mode
//!   --intra-refresh    NVENC intra refresh
//!   --dda              force DXGI Desktop Duplication instead of Windows.Graphics.Capture
//!   --no-cursor        leave the cursor out
//!   --audio            also capture the stream's audio into audio.wav (first codec's run)
//!   --out DIR          where files go (default .\stream-test)
//!   --list             only list targets and encoders
//!
//! Files: capture-h264.h264 and capture-hevc.h265 (Annex B), capture-av1.ivf, audio.wav.
//! Play them with `ffplay <file>` or VLC; `ffprobe -show_frames <file>` lists keyframes.
//!
//! What to check: capture fps close to the display's rate while the screen moves; encode mean
//! under 8 ms at 1440p60; "dropped" all zero; files play with correct colours and no corruption;
//! a keyframe a third of the way in (requested) and the bitrate halving at the halfway mark; in
//! audio.wav, whatever was playing, but not Flux's own voice chat.

#[cfg(not(windows))]
fn main() {
    eprintln!("win_capture_encode runs on Windows only (see the header of this file).");
}

#[cfg(windows)]
fn main() {
    if let Err(e) = win::run() {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}

#[cfg(windows)]
mod win {
    use std::fs::File;
    use std::io::{BufWriter, Seek, SeekFrom, Write};
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex, PoisonError};
    use std::time::{Duration, Instant};

    use flux_stream::platform::{
        adapter_name, create_encoder_with, encoder_caps, list_targets, start_capture_with,
        CaptureOptions, EncoderBackend, EncoderOptions,
    };
    use flux_stream::{
        now_us, AudioChunk, CaptureConfig, CaptureTarget, Codec, ContentMode, EncodedFrame,
        Encoder, EncoderConfig, Frame, TargetKind,
    };
    use windows::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };

    type Res<T> = Result<T, String>;

    struct Args {
        seconds: u64,
        display: usize,
        window: Option<usize>,
        fps: Option<u32>,
        max: Option<(u32, u32)>,
        mbps: Option<f64>,
        codec: Option<Codec>,
        backend: EncoderBackend,
        detail: bool,
        intra_refresh: bool,
        dda: bool,
        cursor: bool,
        audio: bool,
        out: PathBuf,
        list_only: bool,
    }

    fn parse_args() -> Res<Args> {
        let mut a = Args {
            seconds: 10,
            display: 1,
            window: None,
            fps: None,
            max: None,
            mbps: None,
            codec: None,
            backend: EncoderBackend::Auto,
            detail: false,
            intra_refresh: false,
            dda: false,
            cursor: true,
            audio: false,
            out: PathBuf::from("stream-test"),
            list_only: false,
        };
        let mut it = std::env::args().skip(1);
        while let Some(flag) = it.next() {
            let mut value = || it.next().ok_or_else(|| format!("{flag} needs a value"));
            match flag.as_str() {
                "--seconds" => a.seconds = value()?.parse().map_err(|_| "--seconds: a number")?,
                "--display" => a.display = value()?.parse().map_err(|_| "--display: a number")?,
                "--window" => a.window = Some(value()?.parse().map_err(|_| "--window: a number")?),
                "--fps" => a.fps = Some(value()?.parse().map_err(|_| "--fps: a number")?),
                "--mbps" => a.mbps = Some(value()?.parse().map_err(|_| "--mbps: a number")?),
                "--max" => {
                    let v = value()?;
                    let (w, h) = v.split_once(['x', 'X']).ok_or("--max: WxH")?;
                    a.max = Some((
                        w.parse().map_err(|_| "--max: WxH")?,
                        h.parse().map_err(|_| "--max: WxH")?,
                    ));
                }
                "--codec" => {
                    a.codec = Some(match value()?.to_ascii_lowercase().as_str() {
                        "h264" | "avc" => Codec::H264,
                        "hevc" | "h265" => Codec::Hevc,
                        "av1" => Codec::Av1,
                        other => return Err(format!("--codec: unknown {other}")),
                    })
                }
                "--backend" => {
                    a.backend = match value()?.to_ascii_lowercase().as_str() {
                        "auto" => EncoderBackend::Auto,
                        "nvenc" => EncoderBackend::Nvenc,
                        "mf" => EncoderBackend::MediaFoundation,
                        other => return Err(format!("--backend: unknown {other}")),
                    }
                }
                "--out" => a.out = PathBuf::from(value()?),
                "--detail" => a.detail = true,
                "--intra-refresh" => a.intra_refresh = true,
                "--dda" => a.dda = true,
                "--no-cursor" => a.cursor = false,
                "--audio" => a.audio = true,
                "--list" => a.list_only = true,
                "-h" | "--help" => {
                    println!("see the header of crates/flux-stream/examples/win_capture_encode.rs");
                    std::process::exit(0);
                }
                other => return Err(format!("unknown option {other}")),
            }
        }
        Ok(a)
    }

    pub fn run() -> Res<()> {
        // Physical pixels everywhere, as in the Flux desktop app.
        // SAFETY: process-wide setting made before any window or capture exists.
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let args = parse_args()?;
        std::fs::create_dir_all(&args.out).map_err(|e| format!("{}: {e}", args.out.display()))?;

        println!("GPU: {}", adapter_name().map_err(|e| e.to_string())?);
        let targets = list_targets().map_err(|e| e.to_string())?;
        let displays: Vec<&CaptureTarget> = targets
            .iter()
            .filter(|t| t.kind == TargetKind::Display)
            .collect();
        let windows: Vec<&CaptureTarget> = targets
            .iter()
            .filter(|t| t.kind == TargetKind::Window)
            .collect();
        println!("\nDisplays:");
        for (i, t) in displays.iter().enumerate() {
            println!(
                "  {:>2}. {}  {}x{} @ {} Hz  [{}]",
                i + 1,
                t.name,
                t.width,
                t.height,
                t.refresh_hz,
                t.id
            );
        }
        println!("Windows:");
        for (i, t) in windows.iter().enumerate() {
            println!(
                "  {:>2}. {} - {}  {}x{} @ {} Hz",
                i + 1,
                t.app_name.as_deref().unwrap_or("?"),
                t.name,
                t.width,
                t.height,
                t.refresh_hz
            );
        }

        let started = Instant::now();
        let caps = encoder_caps();
        println!(
            "\nHardware encoders (probed in {:.1} s):",
            started.elapsed().as_secs_f64()
        );
        if caps.is_empty() {
            println!("  none");
        }
        for c in &caps {
            println!(
                "  {:?}: {} - up to {}x{} at {} fps",
                c.codec, c.name, c.max_width, c.max_height, c.max_fps
            );
        }
        if args.list_only {
            return Ok(());
        }

        let target = match args.window {
            Some(n) => windows
                .get(n.wrapping_sub(1))
                .copied()
                .ok_or(format!("no window {n}"))?,
            None => displays
                .get(args.display.wrapping_sub(1))
                .copied()
                .ok_or(format!("no display {}", args.display))?,
        };
        let codecs: Vec<Codec> = match args.codec {
            Some(c) => vec![c],
            None => caps.iter().map(|c| c.codec).collect(),
        };
        if codecs.is_empty() {
            return Err(
                "no hardware encoder to test (try --codec h264 --backend mf for the error)".into(),
            );
        }
        println!(
            "\nCapturing \"{}\" for {} s per codec.",
            target.name, args.seconds
        );

        let mut failures = 0;
        for (i, &codec) in codecs.iter().enumerate() {
            let with_audio = args.audio && i == 0;
            match run_codec(&args, target, codec, with_audio) {
                Ok(()) => {}
                Err(e) => {
                    failures += 1;
                    println!("\n{codec:?}: FAILED: {e}");
                }
            }
        }
        if failures > 0 {
            return Err(format!("{failures} codec run(s) failed"));
        }
        println!("\nFiles are in {}", args.out.display());
        Ok(())
    }

    /// Bitrate from docs/STREAMING.md's quality table.
    fn default_bitrate(w: u32, h: u32, fps: u32) -> u64 {
        let pixels = u64::from(w) * u64::from(h);
        let high_rate = fps > 60;
        let mbps = if pixels <= 1280 * 720 {
            6
        } else if pixels <= 1920 * 1080 {
            if high_rate {
                18
            } else {
                12
            }
        } else if pixels <= 2560 * 1440 {
            if high_rate {
                30
            } else {
                20
            }
        } else {
            40
        };
        mbps * 1_000_000
    }

    /// Shared between the capture thread (frames in) and this thread (rate changes, stats).
    struct Pipeline {
        encoder: Option<Box<dyn Encoder>>,
        error: Option<String>,
        want_keyframe: bool,
        config: Option<EncoderConfig>,
    }

    #[derive(Default)]
    struct Output {
        frames: u64,
        keyframes: u64,
        bytes: u64,
        encode_us_sum: u64,
        encode_us_max: u32,
        latency_us_sum: i64,
        latency_us_max: i64,
        first_ts: Option<i64>,
        last_ts: i64,
        writer: Option<Writer>,
        write_error: Option<String>,
    }

    fn run_codec(args: &Args, target: &CaptureTarget, codec: Codec, with_audio: bool) -> Res<()> {
        let fps = args
            .fps
            .unwrap_or(target.refresh_hz)
            .clamp(1, target.refresh_hz.max(1));
        let (ext, ivf) = match codec {
            Codec::H264 => ("h264", false),
            Codec::Hevc => ("h265", false),
            Codec::Av1 => ("ivf", true),
        };
        let path = args.out.join(format!(
            "capture-{}.{ext}",
            format!("{codec:?}").to_ascii_lowercase()
        ));

        let output = Arc::new(Mutex::new(Output::default()));
        let pipeline = Arc::new(Mutex::new(Pipeline {
            encoder: None,
            error: None,
            want_keyframe: false,
            config: None,
        }));

        // Frames: the encoder is made on the first frame, at the size capture actually produces.
        let options = EncoderOptions {
            backend: args.backend,
            intra_refresh: args.intra_refresh,
        };
        let (mode, mbps, out_path) = (
            if args.detail {
                ContentMode::Detail
            } else {
                ContentMode::Motion
            },
            args.mbps,
            path.clone(),
        );
        let (frame_pipeline, frame_output) = (pipeline.clone(), output.clone());
        let on_frame = Box::new(move |frame: Frame| {
            let mut p = frame_pipeline
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if p.error.is_some() {
                return;
            }
            if p.encoder.is_none() {
                let bitrate = mbps.map_or_else(
                    || default_bitrate(frame.width, frame.height, fps),
                    |m| (m * 1e6) as u64,
                );
                let config = EncoderConfig {
                    codec,
                    width: frame.width,
                    height: frame.height,
                    fps,
                    bitrate_bps: bitrate,
                    mode,
                    keyframe_interval: Duration::from_secs(5),
                };
                match Writer::create(&out_path, ivf, frame.width, frame.height) {
                    Ok(w) => {
                        frame_output
                            .lock()
                            .unwrap_or_else(PoisonError::into_inner)
                            .writer = Some(w)
                    }
                    Err(e) => {
                        p.error = Some(e);
                        return;
                    }
                }
                let sink_output = frame_output.clone();
                let sink = Box::new(move |f: EncodedFrame| on_encoded(&sink_output, f));
                match create_encoder_with(&config, &options, sink) {
                    Ok(e) => {
                        p.encoder = Some(e);
                        p.config = Some(config);
                    }
                    Err(e) => {
                        p.error = Some(e.to_string());
                        return;
                    }
                }
            }
            let key = std::mem::take(&mut p.want_keyframe);
            if let Some(Err(e)) = p.encoder.as_mut().map(|enc| enc.encode(&frame, key)) {
                p.error = Some(e.to_string());
            }
        });

        let audio_writer = if with_audio {
            Some(Arc::new(Mutex::new(WavWriter::create(
                &args.out.join("audio.wav"),
            )?)))
        } else {
            None
        };
        let on_audio = audio_writer.clone().map(|w| {
            Box::new(move |chunk: AudioChunk| {
                let _ = w
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .write(&chunk.samples);
            }) as flux_stream::AudioSink
        });

        let config = CaptureConfig {
            target_id: target.id.clone(),
            max_size: args.max,
            fps: Some(fps),
            cursor: args.cursor,
            audio: with_audio,
        };
        let capture_options = CaptureOptions {
            force_desktop_duplication: args.dda,
            ..CaptureOptions::default()
        };
        let mut capturer = start_capture_with(&config, &capture_options, on_frame, on_audio)
            .map_err(|e| e.to_string())?;

        // A requested keyframe a third of the way in; the bitrate halved at the halfway mark and
        // restored at three quarters (both without resetting the encoder).
        let total = Duration::from_secs(args.seconds.max(1));
        let start = Instant::now();
        let (mut keyed, mut halved, mut restored) = (false, false, false);
        while start.elapsed() < total {
            std::thread::sleep(Duration::from_millis(50));
            let t = start.elapsed().as_secs_f64() / total.as_secs_f64();
            let mut p = pipeline.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(e) = p.error.clone() {
                drop(p);
                capturer.stop();
                return Err(e);
            }
            if !keyed && t >= 1.0 / 3.0 {
                keyed = true;
                p.want_keyframe = true;
            }
            let Some(cfg) = p.config.clone() else {
                continue;
            };
            if !halved && t >= 0.5 {
                halved = true;
                if let Some(e) = p.encoder.as_mut() {
                    let _ = e.set_rate(cfg.bitrate_bps / 2, cfg.fps);
                }
            }
            if !restored && t >= 0.75 {
                restored = true;
                if let Some(e) = p.encoder.as_mut() {
                    let _ = e.set_rate(cfg.bitrate_bps, cfg.fps);
                }
            }
        }
        capturer.stop();
        // Let the last frames come out of the encoder.
        std::thread::sleep(Duration::from_millis(300));
        let capture_stats = capturer.stats();
        let mut p = pipeline.lock().unwrap_or_else(PoisonError::into_inner);
        let encoder = p
            .encoder
            .take()
            .ok_or("no frames captured (is the screen locked?)")?;
        let stats = encoder.stats();
        let name = encoder.name();
        drop(encoder);
        let cfg = p.config.clone().expect("set with the encoder");

        let mut out = output.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(w) = out.writer.take() {
            w.finish(out.frames)?;
        }
        if let Some(e) = &out.write_error {
            return Err(format!("writing {}: {e}", path.display()));
        }
        if let Some(w) = audio_writer {
            w.lock().unwrap_or_else(PoisonError::into_inner).finish()?;
        }

        let secs = total.as_secs_f64();
        let span_s = (out.last_ts - out.first_ts.unwrap_or(out.last_ts)) as f64 / 1e6;
        println!(
            "\n{codec:?} via {name}: {}x{} at {} fps target, {:.1} Mbps",
            cfg.width,
            cfg.height,
            cfg.fps,
            cfg.bitrate_bps as f64 / 1e6
        );
        println!(
            "  capture: {} new frames ({:.1} fps), {} repeats, {} dropped, {} skipped for the fps cap",
            capture_stats.frames_delivered,
            capture_stats.frames_delivered as f64 / secs,
            capture_stats.frames_repeated,
            capture_stats.frames_dropped,
            capture_stats.frames_skipped
        );
        println!(
            "  encode:  {} in, {} out, {} dropped, {} keyframes",
            stats.frames_in, stats.frames_out, stats.frames_dropped, stats.keyframes
        );
        if out.frames > 0 {
            println!(
                "  encode time ms: mean {:.2}, max {:.2} (last second: mean {:.2}, max {:.2})",
                out.encode_us_sum as f64 / out.frames as f64 / 1e3,
                f64::from(out.encode_us_max) / 1e3,
                f64::from(stats.encode_us_mean) / 1e3,
                f64::from(stats.encode_us_max) / 1e3
            );
            println!(
                "  presented on screen -> encoded, ms: mean {:.2}, max {:.2}",
                out.latency_us_sum as f64 / out.frames as f64 / 1e3,
                out.latency_us_max as f64 / 1e3
            );
            println!(
                "  output: {:.2} MB, {:.2} Mbps over the run, {} keyframes -> {}",
                out.bytes as f64 / 1e6,
                if span_s > 0.0 {
                    out.bytes as f64 * 8.0 / span_s / 1e6
                } else {
                    0.0
                },
                out.keyframes,
                path.display()
            );
        }
        for note in &capture_stats.notes {
            println!("  note: {note}");
        }
        if with_audio {
            println!(
                "  audio: {} chunks -> {}",
                capture_stats.audio_chunks,
                args.out.join("audio.wav").display()
            );
        }
        Ok(())
    }

    fn on_encoded(output: &Mutex<Output>, f: EncodedFrame) {
        let latency = now_us() - f.timestamp_us;
        let mut o = output.lock().unwrap_or_else(PoisonError::into_inner);
        o.frames += 1;
        o.keyframes += u64::from(f.keyframe);
        o.bytes += f.data.len() as u64;
        o.encode_us_sum += u64::from(f.encode_us);
        o.encode_us_max = o.encode_us_max.max(f.encode_us);
        o.latency_us_sum += latency;
        o.latency_us_max = o.latency_us_max.max(latency);
        let first = *o.first_ts.get_or_insert(f.timestamp_us);
        o.last_ts = f.timestamp_us;
        let result = o
            .writer
            .as_mut()
            .map(|w| w.frame(&f.data, f.timestamp_us - first));
        if let Some(Err(e)) = result {
            o.write_error.get_or_insert(e);
        }
    }

    /// Raw Annex B, or IVF for AV1 (what ffplay and VLC open directly).
    struct Writer {
        file: BufWriter<File>,
        ivf: bool,
    }

    impl Writer {
        fn create(path: &Path, ivf: bool, width: u32, height: u32) -> Res<Self> {
            let file = File::create(path).map_err(|e| format!("{}: {e}", path.display()))?;
            let mut w = Self {
                file: BufWriter::new(file),
                ivf,
            };
            if ivf {
                let mut h = Vec::with_capacity(32);
                h.extend_from_slice(b"DKIF");
                h.extend_from_slice(&0u16.to_le_bytes()); // version
                h.extend_from_slice(&32u16.to_le_bytes()); // header size
                h.extend_from_slice(b"AV01");
                h.extend_from_slice(&(width as u16).to_le_bytes());
                h.extend_from_slice(&(height as u16).to_le_bytes());
                h.extend_from_slice(&1_000_000u32.to_le_bytes()); // timebase: microseconds
                h.extend_from_slice(&1u32.to_le_bytes());
                h.extend_from_slice(&0u32.to_le_bytes()); // frame count, patched in `finish`
                h.extend_from_slice(&0u32.to_le_bytes());
                w.file.write_all(&h).map_err(|e| e.to_string())?;
            }
            Ok(w)
        }

        fn frame(&mut self, data: &[u8], pts_us: i64) -> Res<()> {
            if self.ivf {
                self.file
                    .write_all(&(data.len() as u32).to_le_bytes())
                    .map_err(|e| e.to_string())?;
                self.file
                    .write_all(&(pts_us.max(0) as u64).to_le_bytes())
                    .map_err(|e| e.to_string())?;
            }
            self.file.write_all(data).map_err(|e| e.to_string())
        }

        fn finish(mut self, frames: u64) -> Res<()> {
            self.file.flush().map_err(|e| e.to_string())?;
            if self.ivf {
                // The frame count in the IVF header, now that it's known.
                let file = self.file.get_mut();
                file.seek(SeekFrom::Start(24)).map_err(|e| e.to_string())?;
                file.write_all(&(frames as u32).to_le_bytes())
                    .map_err(|e| e.to_string())?;
            }
            Ok(())
        }
    }

    /// 32-bit float stereo 48 kHz WAV.
    struct WavWriter {
        file: BufWriter<File>,
        samples: u64,
    }

    impl WavWriter {
        fn create(path: &Path) -> Res<Self> {
            let file = File::create(path).map_err(|e| format!("{}: {e}", path.display()))?;
            let mut w = Self {
                file: BufWriter::new(file),
                samples: 0,
            };
            w.header(0)?;
            Ok(w)
        }

        fn header(&mut self, data_bytes: u32) -> Res<()> {
            let mut h = Vec::with_capacity(44);
            h.extend_from_slice(b"RIFF");
            h.extend_from_slice(&(36 + data_bytes).to_le_bytes());
            h.extend_from_slice(b"WAVEfmt ");
            h.extend_from_slice(&16u32.to_le_bytes());
            h.extend_from_slice(&3u16.to_le_bytes()); // IEEE float
            h.extend_from_slice(&2u16.to_le_bytes());
            h.extend_from_slice(&48_000u32.to_le_bytes());
            h.extend_from_slice(&(48_000u32 * 8).to_le_bytes());
            h.extend_from_slice(&8u16.to_le_bytes());
            h.extend_from_slice(&32u16.to_le_bytes());
            h.extend_from_slice(b"data");
            h.extend_from_slice(&data_bytes.to_le_bytes());
            self.file.write_all(&h).map_err(|e| e.to_string())
        }

        fn write(&mut self, samples: &[f32]) -> Res<()> {
            for s in samples {
                self.file
                    .write_all(&s.to_le_bytes())
                    .map_err(|e| e.to_string())?;
            }
            self.samples += samples.len() as u64;
            Ok(())
        }

        fn finish(&mut self) -> Res<()> {
            let bytes = (self.samples * 4).min(u64::from(u32::MAX - 36)) as u32;
            self.file.flush().map_err(|e| e.to_string())?;
            self.file
                .get_mut()
                .seek(SeekFrom::Start(0))
                .map_err(|e| e.to_string())?;
            self.header(bytes)?;
            self.file.flush().map_err(|e| e.to_string())
        }
    }
}
