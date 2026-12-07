//! Build steps for the desktop shell.
//!
//! * The noise suppression model, DPDFNet-2, ships with the app: its weights
//!   (Apache-2.0, Ceva-IP/DPDFNet on Hugging Face) are bundled as a resource
//!   from `resources/models/dpdfnet/`. They are not in git; this script puts
//!   them there once, copied from `$FLUX_AUDIO_MODELS_DIR` when a verified
//!   copy is there, otherwise downloaded from a pinned revision and checked
//!   against its SHA-256 (the same file `crates/flux-audio/scripts/
//!   fetch-dpdfnet.sh` fetches). The app never downloads anything itself.
//! * libwebrtc's Objective-C categories need `-ObjC` on macOS.
//! * Every command gets a permission (`src/commands.rs`), so none can be called unless a
//!   capability in `capabilities/` grants it.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use sha2::{Digest, Sha256};

include!("src/commands.rs");

const DPDFNET2_FILE: &str = "dpdfnet2_48khz_hr.onnx";
const DPDFNET2_SHA256: &str = "7f0575a5cec0ba4ffd8f8bd657e06d007e4ccdd955d76faab922b9d3291dc14b";
const DPDFNET2_URL: &str = "https://huggingface.co/Ceva-IP/DPDFNet/resolve/dd6818d00f50c836fed43a6243ebe49116de5964/onnx/dpdfnet2_48khz_hr.onnx";

fn sha256(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    Some(
        Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect(),
    )
}

fn ensure_dpdfnet2() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let dest = manifest
        .join("resources/models/dpdfnet")
        .join(DPDFNET2_FILE);
    println!("cargo:rerun-if-changed={}", dest.display());
    println!("cargo:rerun-if-env-changed=FLUX_AUDIO_MODELS_DIR");
    if sha256(&dest).as_deref() == Some(DPDFNET2_SHA256) {
        return;
    }
    fs::create_dir_all(dest.parent().unwrap()).expect("create resources/models/dpdfnet");

    if let Some(dir) = env::var_os("FLUX_AUDIO_MODELS_DIR") {
        let src = PathBuf::from(dir).join("dpdfnet").join(DPDFNET2_FILE);
        if sha256(&src).as_deref() == Some(DPDFNET2_SHA256) {
            fs::copy(&src, &dest).expect("copy the DPDFNet-2 weights");
            return;
        }
    }

    let part = dest.with_extension("onnx.part");
    let fetched = Command::new("curl")
        .args(["-fsSL", "--retry", "3", "-o"])
        .arg(&part)
        .arg(DPDFNET2_URL)
        .status()
        .is_ok_and(|s| s.success());
    let verified = fetched && sha256(&part).as_deref() == Some(DPDFNET2_SHA256);
    if !verified {
        let _ = fs::remove_file(&part);
        panic!(
            "the DPDFNet-2 weights ({DPDFNET2_FILE}) are missing and could not be downloaded; \
             fetch them with `crates/flux-audio/scripts/fetch-dpdfnet.sh src-tauri/resources/models` \
             or set FLUX_AUDIO_MODELS_DIR to a directory holding dpdfnet/{DPDFNET2_FILE}"
        );
    }
    fs::rename(&part, &dest).expect("move the DPDFNet-2 weights into place");
}

fn main() {
    ensure_dpdfnet2();
    let os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if os == "macos" {
        println!("cargo:rustc-link-arg=-ObjC");
    }
    // Windows: the dialog plugin imports TaskDialogIndirect, which only Common Controls 6 has.
    // tauri-build embeds the manifest that asks for it in the app binary alone, so the test
    // binaries failed to start (STATUS_ENTRYPOINT_NOT_FOUND). The linker embeds it in every
    // binary of this package instead, and tauri-build adds none of its own.
    let mut windows = tauri_build::WindowsAttributes::new();
    if os == "windows" {
        let manifest = Path::new(&env::var("CARGO_MANIFEST_DIR").unwrap()).join("windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
        windows = tauri_build::WindowsAttributes::new_without_app_manifest();
    }
    println!("cargo:rerun-if-changed=src/commands.rs");
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    if let Err(error) = tauri_build::try_build(
        tauri_build::Attributes::new().windows_attributes(windows).app_manifest(manifest),
    ) {
        // As tauri_build::build() reports it.
        println!("{error:#}");
        std::process::exit(1);
    }
}
