//! A software AV1 encoder (rav1e), for measurements only: no Mac so far encodes AV1 in
//! hardware, and the stream harness needs an AV1 publisher to check AV1 end to end through
//! LiveKit (docs/STREAMING.md, "Codec choice"). Built with the `soft-av1` feature and used
//! only when `FLUX_STREAM_SOFT_AV1=1`; never in the app.
//!
//! Each frame's NV12 surface is read on the caller's thread (scaled to the session's size by
//! nearest neighbour if it differs) and encoded on a worker thread; rav1e runs in low-latency
//! mode at a fixed quantizer, so the rate the network asks for is not followed.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use rav1e::prelude::*;

use crate::{
    Codec, EncodedFrame, EncodedSink, Encoder, EncoderCaps, EncoderConfig, EncoderStats, Frame,
    Result, StreamError,
};

/// Whether the harness asked for the software encoder.
pub fn enabled() -> bool {
    std::env::var("FLUX_STREAM_SOFT_AV1").as_deref() == Ok("1")
}

/// What it is listed as: up to 1080p at 60 (in practice it keeps up with less).
pub fn caps() -> EncoderCaps {
    EncoderCaps {
        codec: Codec::Av1,
        max_width: 1920,
        max_height: 1080,
        max_fps: 60,
        name: "rav1e AV1 (software, measurements only)".into(),
    }
}

struct Job {
    y: Vec<u8>,
    u: Vec<u8>,
    v: Vec<u8>,
    key: bool,
    timestamp_us: i64,
}

#[derive(Default)]
struct Counters {
    frames_in: AtomicU64,
    /// Frames rav1e has taken. It holds two or three for its lookahead before the first comes
    /// out; counting them as out (in [`EncoderStats`]) keeps the pipeline, which allows two in
    /// flight, feeding it.
    frames_taken: AtomicU64,
    frames_out: AtomicU64,
    frames_dropped: AtomicU64,
    keyframes: AtomicU64,
    times: Mutex<VecDeque<(Instant, u32)>>,
}

pub struct SoftAv1Encoder {
    width: u32,
    height: u32,
    tx: Option<mpsc::Sender<Job>>,
    worker: Option<JoinHandle<()>>,
    counters: Arc<Counters>,
}

impl SoftAv1Encoder {
    pub fn new(config: &EncoderConfig, mut out: EncodedSink) -> Result<SoftAv1Encoder> {
        let (w, h) = (config.width & !1, config.height & !1);
        let mut enc = rav1e::config::EncoderConfig::with_speed_preset(10);
        enc.width = w as usize;
        enc.height = h as usize;
        enc.time_base = Rational::new(1, config.fps.max(1) as u64);
        enc.low_latency = true;
        enc.min_key_frame_interval = 0;
        enc.max_key_frame_interval =
            (config.keyframe_interval.as_secs_f64() * config.fps.max(1) as f64).max(1.0) as u64;
        enc.quantizer = 120;
        enc.bitrate = 0;
        enc.tiles = 16;
        enc.speed_settings.rdo_lookahead_frames = 1;
        enc.speed_settings.scene_detection_mode = SceneDetectionSpeed::None;
        let cfg = Config::new().with_encoder_config(enc).with_threads(8);
        let mut ctx: Context<u8> = cfg
            .new_context()
            .map_err(|e| StreamError::Platform(format!("rav1e: {e}")))?;
        let counters = Arc::new(Counters::default());
        let (tx, rx) = mpsc::channel::<Job>();
        let c2 = counters.clone();
        let worker = std::thread::Builder::new()
            .name("flux-soft-av1".into())
            .spawn(move || {
                for job in rx {
                    // The time rav1e spends on each frame (not the frames it holds for its
                    // lookahead): what the pipeline judges the encoder's speed by.
                    let started = Instant::now();
                    let mut f = ctx.new_frame();
                    f.planes[0].copy_from_raw_u8(&job.y, w as usize, 1);
                    f.planes[1].copy_from_raw_u8(&job.u, (w / 2) as usize, 1);
                    f.planes[2].copy_from_raw_u8(&job.v, (w / 2) as usize, 1);
                    let params = FrameParameters {
                        frame_type_override: if job.key {
                            FrameTypeOverride::Key
                        } else {
                            FrameTypeOverride::No
                        },
                        opaque: Some(Opaque::new(job.timestamp_us)),
                        ..Default::default()
                    };
                    if ctx.send_frame((f, params)).is_err() {
                        c2.frames_dropped.fetch_add(1, Ordering::Relaxed);
                        continue;
                    }
                    c2.frames_taken.fetch_add(1, Ordering::Relaxed);
                    let mut packets = Vec::new();
                    loop {
                        match ctx.receive_packet() {
                            Ok(p) => packets.push(p),
                            Err(EncoderStatus::Encoded) => continue,
                            Err(_) => break,
                        }
                    }
                    let encode_us = started.elapsed().as_micros() as u32;
                    {
                        let mut t = c2.times.lock().unwrap();
                        t.push_back((Instant::now(), encode_us));
                        prune(&mut t);
                    }
                    for p in packets {
                        let timestamp_us = p
                            .opaque
                            .and_then(|o| o.downcast::<i64>().ok())
                            .map_or(0, |b| *b);
                        let keyframe = p.frame_type == FrameType::KEY;
                        c2.frames_out.fetch_add(1, Ordering::Relaxed);
                        if keyframe {
                            c2.keyframes.fetch_add(1, Ordering::Relaxed);
                        }
                        out(EncodedFrame {
                            codec: Codec::Av1,
                            data: p.data,
                            keyframe,
                            width: w,
                            height: h,
                            timestamp_us,
                            encode_us,
                        });
                    }
                }
            })
            .map_err(|e| StreamError::Platform(e.to_string()))?;
        log::info!(
            "rav1e AV1 {w}x{h}@{} (software, measurements only)",
            config.fps
        );
        Ok(SoftAv1Encoder {
            width: w,
            height: h,
            tx: Some(tx),
            worker: Some(worker),
            counters,
        })
    }
}

fn prune(t: &mut VecDeque<(Instant, u32)>) {
    while t
        .front()
        .is_some_and(|(at, _)| at.elapsed() > Duration::from_secs(1))
    {
        t.pop_front();
    }
}

impl Encoder for SoftAv1Encoder {
    fn encode(&mut self, frame: &Frame, force_keyframe: bool) -> Result<()> {
        let (w, h) = (self.width as usize, self.height as usize);
        let map = frame.surface.read();
        let (sw, sh) = (
            frame.surface.width() as usize,
            frame.surface.height() as usize,
        );
        let (y_src, ys) = map.plane(0);
        let (uv_src, uvs) = map.plane(1);
        let mut y = vec![0u8; w * h];
        for (r, row) in y.chunks_exact_mut(w).enumerate() {
            let src = &y_src[(r * sh / h) * ys..];
            for (c, px) in row.iter_mut().enumerate() {
                *px = src[c * sw / w];
            }
        }
        let (cw, ch) = (w / 2, h / 2);
        let (mut u, mut v) = (vec![0u8; cw * ch], vec![0u8; cw * ch]);
        for r in 0..ch {
            let src = &uv_src[(r * (sh / 2) / ch) * uvs..];
            for c in 0..cw {
                let x = c * (sw / 2) / cw;
                u[r * cw + c] = src[2 * x];
                v[r * cw + c] = src[2 * x + 1];
            }
        }
        drop(map);
        self.counters.frames_in.fetch_add(1, Ordering::Relaxed);
        let job = Job {
            y,
            u,
            v,
            key: force_keyframe,
            timestamp_us: frame.timestamp_us,
        };
        if self.tx.as_ref().is_none_or(|tx| tx.send(job).is_err()) {
            self.counters.frames_dropped.fetch_add(1, Ordering::Relaxed);
            return Err(StreamError::Platform("rav1e worker gone".into()));
        }
        Ok(())
    }

    fn set_rate(&mut self, _bitrate_bps: u64, _fps: u32) -> Result<()> {
        Ok(())
    }

    fn stats(&self) -> EncoderStats {
        let c = &self.counters;
        let (mean, max) = {
            let mut t = c.times.lock().unwrap();
            prune(&mut t);
            let n = t.len().max(1) as u64;
            let sum: u64 = t.iter().map(|(_, us)| *us as u64).sum();
            (
                (sum / n) as u32,
                t.iter().map(|(_, us)| *us).max().unwrap_or(0),
            )
        };
        EncoderStats {
            frames_in: c.frames_in.load(Ordering::Relaxed),
            frames_out: c.frames_taken.load(Ordering::Relaxed),
            frames_dropped: c.frames_dropped.load(Ordering::Relaxed),
            keyframes: c.keyframes.load(Ordering::Relaxed),
            encode_us_mean: mean,
            encode_us_max: max,
        }
    }

    fn name(&self) -> String {
        caps().name
    }
}

impl Drop for SoftAv1Encoder {
    fn drop(&mut self) {
        self.tx.take();
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
    }
}
