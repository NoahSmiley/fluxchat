//! The Windows backend's platform-free parts (bitstream clean-up, encoder stats, clock
//! rebasing, NVENC presets), built from their source files so their unit tests run on every
//! host, including the Mac the backend is written on. On Windows the same files are also
//! compiled into the crate.

#![allow(dead_code, unused_imports)]

// The included files name the contract as `crate::...`; this test crate re-exports it.
use flux_stream::{Codec, ContentMode, EncoderStats};

#[path = "../src/windows/bitstream.rs"]
mod bitstream;
#[path = "../src/windows/clock.rs"]
mod clock;
#[path = "../src/windows/geometry.rs"]
mod geometry;
#[path = "../src/windows/preset.rs"]
mod preset;
#[path = "../src/windows/stats.rs"]
mod stats;

/// `clock.rs` refers to the crate clock on Windows only; keep the name resolvable everywhere.
fn now_us() -> i64 {
    flux_stream::now_us()
}
