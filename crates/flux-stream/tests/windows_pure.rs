//! The Windows backend's platform-free parts (bitstream clean-up, scaling geometry, NVENC
//! presets), built from their source files so their unit tests run on every host, including the
//! Mac the backend is written on. On Windows the same files are also compiled into the crate.

#![allow(dead_code, unused_imports)]

// The included files name the contract as `crate::...`; this test crate re-exports it.
use flux_stream::{Codec, ContentMode};

#[path = "../src/windows/bitstream.rs"]
mod bitstream;
#[path = "../src/windows/geometry.rs"]
mod geometry;
#[path = "../src/windows/preset.rs"]
mod preset;
