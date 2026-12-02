//! Native pieces of flux-audio:
//!
//! * `webrtc-apm`: compiles `csrc/flux_apm.cc`, a C ABI over
//!   `webrtc::AudioProcessing`, against the headers of the prebuilt
//!   libwebrtc that `webrtc-sys` downloads, with the same defines and
//!   language flags `webrtc-sys` uses. The library itself is linked by
//!   `webrtc-sys`.
//! * `fastenhancer`: compiles the vendored faster-enhancer.c runtime
//!   (FastEnhancer-M, 48 kHz, int8), mirroring the upstream CMakeLists.txt:
//!   baseline flags everywhere, per-file ISA flags for the SIMD tiers,
//!   runtime dispatch picks the best tier at load time. Sets `cfg(flux_fe)`
//!   only when the engine was built, so the Rust side reports the model as
//!   unavailable on unsupported targets (MSVC, non-arm64/x86_64).

use std::env;
use std::path::{Path, PathBuf};

fn main() {
    println!("cargo::rustc-check-cfg=cfg(flux_fe)");
    println!("cargo:rerun-if-changed=build.rs");
    if env::var_os("CARGO_FEATURE_WEBRTC_APM").is_some() {
        build_apm_shim();
    }
    if env::var_os("CARGO_FEATURE_FASTENHANCER").is_some() {
        build_fastenhancer();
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

fn build_fastenhancer() {
    let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    if arch != "aarch64" && arch != "x86_64" {
        println!("cargo:warning=flux-audio: FastEnhancer supports arm64/x86_64 only; disabled for {arch}");
        return;
    }
    if target_env == "msvc" {
        println!(
            "cargo:warning=flux-audio: faster-enhancer.c needs a GNU-style C compiler (clang/gcc); disabled for MSVC targets"
        );
        return;
    }

    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let fe = manifest.join("vendor/faster-enhancer");
    let src = fe.join("src");
    println!("cargo:rerun-if-changed=vendor/faster-enhancer/src");
    println!("cargo:rerun-if-changed=vendor/faster-enhancer/include");
    println!("cargo:rerun-if-changed=csrc/flux_fe_shim.c");

    let mut objects = Vec::new();
    let mut compile = |files: &[PathBuf], extra: &[&str]| {
        let mut b = cc::Build::new();
        b.include(fe.join("include"))
            .include(&src)
            .include(src.join("internal"))
            .std("c11")
            // The engine is only usable optimized; keep -O3 even in debug
            // profiles so `cargo test` stays real-time.
            .opt_level(3)
            .debug(false)
            .warnings(false)
            .define("NDEBUG", None);
        for flag in [
            "-fno-math-errno",
            "-fno-trapping-math",
            "-ffinite-math-only",
            "-fmerge-all-constants",
            "-fno-exceptions",
            "-fno-stack-protector",
            "-fvisibility=hidden",
        ] {
            b.flag_if_supported(flag);
        }
        for flag in extra {
            b.flag(flag);
        }
        b.files(files);
        objects.extend(b.compile_intermediates());
    };

    let p = |rel: &str| -> PathBuf { src.join(rel) };
    let shim = manifest.join("csrc/flux_fe_shim.c");

    if arch == "aarch64" {
        let mut baseline = core_sources(&src);
        baseline.push(shim);
        baseline.extend([
            p("qgemm/arm/cpu_arm.c"),
            p("qgemm/arm/qgemm_neon.c"),
            p("fft/fft_neon.c"),
        ]);
        compile(&baseline, &[]);
        compile(
            &[p("qgemm/arm/qgemm_dotprod.c")],
            &["-march=armv8.2-a+dotprod"],
        );
        compile(
            &[p("qgemm/arm/qgemm_i8mm.c")],
            &["-march=armv8.6-a+dotprod+i8mm"],
        );
    } else {
        // TUs that gate SIMD paths on AVX2 at preprocess time (upstream
        // FE_X86_AVX2_TUS). Everything else stays baseline so CPU detection
        // cannot SIGILL.
        let avx2_tus = [
            "winograd/fe_winograd.c",
            "qgemm/qgemm_quant.c",
            "nn/fe_activations.c",
            "nn/fe_attention.c",
            "fe_engine.c",
            "nn/fe_gru.c",
            "nn/fe_qgemm.c",
            "nn/fe_sgemm.c",
            "fe_stft.c",
            "nn/fe_vec.c",
        ];
        let avx2_paths: Vec<PathBuf> = avx2_tus.iter().map(|r| p(r)).collect();
        let mut baseline: Vec<PathBuf> = core_sources(&src)
            .into_iter()
            .filter(|f| !avx2_paths.contains(f))
            .collect();
        baseline.push(shim);
        baseline.push(p("qgemm/x86/cpu_x86.c"));
        compile(&baseline, &[]);
        compile(&avx2_paths, &["-mavx2", "-mfma", "-mf16c"]);
        compile(
            &[p("qgemm/x86/qgemm_avx2.c"), p("fft/fft_avx2.c")],
            &["-mavx2", "-mfma"],
        );
        compile(
            &[p("qgemm/x86/qgemm_avxvnni.c")],
            &["-mavx2", "-mfma", "-mavxvnni"],
        );
        compile(
            &[p("qgemm/x86/qgemm_avx512vnni.c"), p("fft/fft_avx512.c")],
            &[
                "-mavx2",
                "-mfma",
                "-mavxvnni",
                "-mavx512f",
                "-mavx512bw",
                "-mavx512vl",
                "-mavx512vnni",
            ],
        );
    }

    let mut archive = cc::Build::new();
    archive.objects(&objects);
    archive.compile("flux_fe");
    println!("cargo:rustc-cfg=flux_fe");
}

/// Architecture-independent engine sources. `fe_pipeline.c` (the upstream
/// single-global-instance API) is replaced by `csrc/flux_fe_shim.c`.
fn core_sources(src: &Path) -> Vec<PathBuf> {
    [
        "fe_engine.c",
        "fe_fft.c",
        "fe_profile.c",
        "fe_stft.c",
        "fe_weights.c",
        "nn/fe_activations.c",
        "nn/fe_attention.c",
        "nn/fe_conv.c",
        "nn/fe_gru.c",
        "nn/fe_qgemm.c",
        "nn/fe_sgemm.c",
        "nn/fe_vec.c",
        "qgemm/qgemm_dispatch.c",
        "qgemm/qgemm_pack.c",
        "qgemm/qgemm_quant.c",
        "winograd/fe_winograd.c",
    ]
    .iter()
    .map(|r| src.join(r))
    .collect()
}
