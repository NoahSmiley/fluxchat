//! The Windows backend's platform-free parts (clock rebasing, GPU scaling geometry), built from
//! their source files so their unit tests run on every host, including the Mac the backend is
//! written on. On Windows the same files are also compiled into the crate.

#![allow(dead_code, unused_imports)]

#[path = "../src/windows/clock.rs"]
mod clock;
#[path = "../src/windows/geometry.rs"]
mod geometry;

/// `clock.rs` refers to the crate clock on Windows only; keep the name resolvable everywhere.
fn now_us() -> i64 {
    flux_stream::now_us()
}
