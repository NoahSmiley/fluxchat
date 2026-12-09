# webrtc-sys

> Vendored copy of LiveKit's webrtc-sys 0.3.55 (Apache-2.0, see LICENSE and
> NOTICE.md), modified for Flux. The changes are in the C++ glue only and
> link against the same prebuilt libwebrtc: `src/flux.cpp`,
> `include/livekit/flux.h` and `src/flux.rs` are new, and the edits to
> `build.rs`, `src/lib.rs`, `src/peer_connection.cpp`,
> `src/peer_connection_factory.cpp`, `src/jsep.cpp`,
> `src/synthetic_audio_device.cpp` and
> `include/livekit/synthetic_audio_device.h`, `src/frame_cryptor.cpp` and
> `include/livekit/frame_cryptor.h` are marked `Flux:` (the last two: the
> server's server-injected-frame trailer is never installed, so no frame skips
> decryption, docs/E2EE.md). The workspace
> uses it through `[patch.crates-io]`.
>
> Flux builds it for macOS and Windows only, the platforms the desktop app
> ships on, and `build.rs` stops with an error on any other target. Upstream's
> Linux, Android and iOS parts are removed: the NVIDIA, VA-API and Jetson
> encoders, the lazy-loading stubs, the DMA-BUF frame buffer, the Android
> bindings, the Linux benchmarks under `test/`, their `#if` blocks in the
> shared sources, and upstream's `libwebrtc/` build scripts and patches: Flux
> links LiveKit's prebuilt libwebrtc (downloaded by `build.rs`), so nothing
> here builds libwebrtc from source. A custom build can still be used through
> `LK_CUSTOM_WEBRTC`; the scripts for making one are in LiveKit's
> `rust-sdks` repository (`webrtc-sys/libwebrtc/`).

This crate provides wrapper over the WebRTC API for use from Rust.
We use the crate [cxx.rs](https://cxx.rs/) to simplify our bindings.

## Wrappers

Most of our wrappers use the cxx.rs types compatible with Rust.
As most of our wrappers are stateless, we allow multiple instances of a specific wrapper to point to the same underlying webrtc pointer. (e.g: multiple livekit::MediaStreamTrack pointing to the same webrtc::MediaStreamTrackInterface).

Threadsafe methods use the const keyword so we can easily call them from the Rust side without worrying about the mutability of the object. (This is similar on how Cell/UnsafeCell works but implemented on the C++ side: interior mutability).

## Code

We also use this C++ code to provide other needed utilities/features on the Rust side (e.g: tiny bindings to libyuv).

