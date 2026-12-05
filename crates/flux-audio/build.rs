//! Native piece of flux-audio, the `webrtc-apm` feature: compiles
//! `csrc/flux_apm.cc`, a C ABI over `webrtc::AudioProcessing`, against the
//! headers of the prebuilt libwebrtc that `webrtc-sys` downloads, with the
//! same defines and language flags `webrtc-sys` uses. The library itself is
//! linked by `webrtc-sys`.

use std::env;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if env::var_os("CARGO_FEATURE_WEBRTC_APM").is_some() {
        build_apm_shim();
    }
}

#[cfg(feature = "webrtc-apm")]
fn build_apm_shim() {
    println!("cargo:rerun-if-changed=csrc/flux_apm.cc");
    println!("cargo:rerun-if-env-changed=LK_CUSTOM_WEBRTC");
    let webrtc_dir = webrtc_sys_build::webrtc_dir();
    if !webrtc_dir.exists() {
        // Same idempotent, lock-protected download webrtc-sys performs.
        webrtc_sys_build::download_webrtc().expect("download prebuilt libwebrtc");
    }
    let include = webrtc_dir.join("include");
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    let mut b = cc::Build::new();
    b.cpp(true)
        .file("csrc/flux_apm.cc")
        .include(&include)
        .include(include.join("third_party/abseil-cpp"))
        .warnings(false)
        .define("WEBRTC_APM_DEBUG_DUMP", "0");
    for (key, value) in webrtc_sys_build::webrtc_defines() {
        b.define(key.as_str(), value.as_deref());
    }
    if target_env == "msvc" {
        b.flag("/std:c++20").flag("/EHsc");
    } else {
        b.flag("-std=c++20").flag("-fno-exceptions");
        if target_os == "macos" || target_os == "ios" {
            b.flag("-stdlib=libc++");
        }
    }
    b.compile("flux_apm");
}

#[cfg(not(feature = "webrtc-apm"))]
fn build_apm_shim() {}
