//! VideoToolbox, measured in real time (docs/STREAMING.md, "Measured, not assumed"): one
//! session fed the synthetic source's moving picture at a fixed frame rate, with a bounded
//! number of frames in the encoder at once, reporting per second what came out (frames,
//! bitrate against the target), the time each frame spent in the encoder, and drops.
//!
//! ```text
//! cargo run --release -p flux-stream --example vt_bench -- --codec hevc --size 3456x2234 \
//!     --fps 60 --inflight 2 --mode ll --bitrate 20000 --drop-at 3 --drop-to 4000
//! ```
//!
//! `--mode ll` is the stream's low-latency rate control, `--mode fast` the normal mode with
//! speed priority (`FLUX_STREAM_VT=fast`); `--inflight N` lets N frames be in the encoder at
//! once (frames that find it full are skipped and counted); `--drop-at S --drop-to K` moves the
//! target to K kbps after S seconds, to see how fast the output follows. Prints one JSON line.

#[cfg(target_os = "macos")]
fn main() {
    if let Err(e) = mac::run() {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("vt_bench runs on macOS");
}

#[cfg(target_os = "macos")]
mod mac {
    use std::sync::{Arc, Condvar, Mutex};
    use std::time::{Duration, Instant};

    use flux_stream::mac::encoder::VtEncoder;
    use flux_stream::mac::{Pool, Surface};
    use flux_stream::synthetic::Renderer;
    use flux_stream::{Codec, ContentMode, Encoder, EncoderConfig, Frame};

    struct Args {
        codec: Codec,
        size: (u32, u32),
        fps: u32,
        seconds: f64,
        inflight: u64,
        mode: String,
        bitrate_kbps: u64,
        drop_at: Option<f64>,
        drop_to_kbps: u64,
        key_every: Option<f64>,
    }

    fn args() -> Result<Args, String> {
        let mut a = Args {
            codec: Codec::Hevc,
            size: (2560, 1440),
            fps: 60,
            seconds: 6.0,
            inflight: 1,
            mode: "ll".into(),
            bitrate_kbps: 20_000,
            drop_at: None,
            drop_to_kbps: 4_000,
            key_every: None,
        };
        let mut it = std::env::args().skip(1);
        while let Some(f) = it.next() {
            let mut v = || it.next().ok_or(format!("{f} needs a value"));
            let num = |s: String| s.parse::<f64>().map_err(|e| e.to_string());
            match f.as_str() {
                "--codec" => {
                    a.codec = match v()?.as_str() {
                        "h264" => Codec::H264,
                        "hevc" => Codec::Hevc,
                        "av1" => Codec::Av1,
                        c => return Err(format!("codec {c}")),
                    }
                }
                "--size" => {
                    let s = v()?;
                    let (w, h) = s.split_once('x').ok_or("--size WxH")?;
                    a.size = (
                        w.parse().map_err(|_| "width")?,
                        h.parse().map_err(|_| "height")?,
                    );
                }
                "--fps" => a.fps = num(v()?)? as u32,
                "--seconds" => a.seconds = num(v()?)?,
                "--inflight" => a.inflight = num(v()?)? as u64,
                "--mode" => a.mode = v()?,
                "--bitrate" => a.bitrate_kbps = num(v()?)? as u64,
                "--drop-at" => a.drop_at = Some(num(v()?)?),
                "--drop-to" => a.drop_to_kbps = num(v()?)? as u64,
                "--key-every" => a.key_every = Some(num(v()?)?),
                o => return Err(format!("unknown argument {o}")),
            }
        }
        Ok(a)
    }

    #[derive(Default)]
    struct Out {
        /// (completed at, encode µs, bytes, keyframe)
        frames: Vec<(Instant, u32, usize, bool)>,
    }

    fn percentile(v: &mut [u32], p: f64) -> f64 {
        if v.is_empty() {
            return 0.0;
        }
        v.sort_unstable();
        v[((v.len() - 1) as f64 * p).round() as usize] as f64 / 1000.0
    }

    pub fn run() -> Result<(), String> {
        let a = args()?;
        if a.mode == "fast" {
            std::env::set_var("FLUX_STREAM_VT", "fast");
        }
        let (w, h) = a.size;
        // Distinct moving frames, rendered ahead (the renderer is too slow for 4K in real time).
        const N: usize = 24;
        let pool = Pool::nv12(w, h, N as u32).map_err(|e| e.to_string())?;
        let mut renderer = Renderer::new(w, h);
        let mut surfaces: Vec<Surface> = Vec::new();
        for i in 0..N {
            let mut s = pool.get().map_err(|e| e.to_string())?;
            {
                let mut m = s.write();
                let (y, ys) = m.plane_mut(0);
                let (yp, ylen) = (y.as_mut_ptr(), y.len());
                let (uv, uvs) = m.plane_mut(1);
                // SAFETY: the two planes of one locked buffer do not overlap.
                let y = unsafe { std::slice::from_raw_parts_mut(yp, ylen) };
                renderer.render_nv12(i as u64 * 3, y, ys, uv, uvs);
            }
            surfaces.push(s);
        }
        let out = Arc::new((Mutex::new(Out::default()), Condvar::new()));
        let o2 = out.clone();
        let config = EncoderConfig {
            codec: a.codec,
            width: w,
            height: h,
            fps: a.fps,
            bitrate_bps: a.bitrate_kbps * 1000,
            mode: ContentMode::Motion,
            keyframe_interval: Duration::from_secs(60),
        };
        let mut enc = VtEncoder::new(
            &config,
            Box::new(move |f| {
                o2.0.lock().unwrap().frames.push((
                    Instant::now(),
                    f.encode_us,
                    f.data.len(),
                    f.keyframe,
                ));
                o2.1.notify_all();
            }),
        )
        .map_err(|e| e.to_string())?;
        let period = Duration::from_secs_f64(1.0 / a.fps as f64);
        let start = Instant::now();
        let (mut submitted, mut skipped) = (0u64, 0u64);
        let mut dropped_target = false;
        let mut last_key = start;
        let mut n = 0u64;
        while start.elapsed().as_secs_f64() < a.seconds {
            let due = start + period * n as u32;
            let now = Instant::now();
            if due > now {
                std::thread::sleep(due - now);
            }
            if !dropped_target
                && a.drop_at
                    .is_some_and(|t| start.elapsed().as_secs_f64() >= t)
            {
                dropped_target = true;
                enc.set_rate(a.drop_to_kbps * 1000, a.fps)
                    .map_err(|e| e.to_string())?;
            }
            let st = enc.stats();
            let in_flight = st.frames_in - st.frames_out - st.frames_dropped;
            if in_flight >= a.inflight {
                skipped += 1;
            } else {
                let key = n == 0
                    || a.key_every
                        .is_some_and(|k| last_key.elapsed().as_secs_f64() >= k);
                if key {
                    last_key = Instant::now();
                }
                let frame = Frame {
                    width: w,
                    height: h,
                    timestamp_us: (n as i64) * 1_000_000 / a.fps as i64,
                    repeated: false,
                    surface: surfaces[n as usize % N].clone(),
                };
                enc.encode(&frame, key).map_err(|e| e.to_string())?;
                submitted += 1;
            }
            n += 1;
        }
        // Let the last frames out.
        std::thread::sleep(Duration::from_millis(200));
        let st = enc.stats();
        drop(enc);
        let o = out.0.lock().unwrap();
        // Per second: frames, kbps.
        let secs = a.seconds.ceil() as usize;
        let mut per = vec![(0u32, 0usize); secs + 1];
        for (at, _, bytes, _) in &o.frames {
            let s = at.duration_since(start).as_secs() as usize;
            if s < per.len() {
                per[s].0 += 1;
                per[s].1 += bytes;
            }
        }
        let mut lat: Vec<u32> = o.frames.iter().skip(5).map(|f| f.1).collect();
        let keys: Vec<usize> = o.frames.iter().filter(|f| f.3).map(|f| f.2).collect();
        let deltas: Vec<usize> = o
            .frames
            .iter()
            .skip(5)
            .filter(|f| !f.3)
            .map(|f| f.2)
            .collect();
        let mean_delta = deltas.iter().sum::<usize>() / deltas.len().max(1);
        println!(
            "{{\"codec\":\"{:?}\",\"size\":\"{}x{}\",\"fps\":{},\"mode\":\"{}\",\"inflight\":{},\"submitted\":{},\"skipped\":{},\"out\":{},\"dropped\":{},\"outFps\":{:.1},\"encMs\":{{\"mean\":{:.2},\"p50\":{:.2},\"p95\":{:.2},\"max\":{:.2}}},\"keyBytes\":{:?},\"deltaBytesMean\":{},\"perSecond\":[{}]}}",
            a.codec,
            w,
            h,
            a.fps,
            a.mode,
            a.inflight,
            submitted,
            skipped,
            o.frames.len(),
            st.frames_dropped,
            o.frames.len() as f64 / a.seconds,
            lat.iter().map(|v| *v as f64).sum::<f64>() / lat.len().max(1) as f64 / 1000.0,
            percentile(&mut lat, 0.5),
            percentile(&mut lat, 0.95),
            percentile(&mut lat, 1.0),
            keys,
            mean_delta,
            per.iter()
                .take(secs)
                .map(|(f, b)| format!("[{f},{}]", b * 8 / 1000))
                .collect::<Vec<_>>()
                .join(","),
        );
        Ok(())
    }
}
