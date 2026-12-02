fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    // libwebrtc's Objective-C categories (NSString+StdString, used as soon as
    // the peer connection factory lists its codecs) only survive linking when
    // the linker loads every Objective-C member of the static library. This
    // covers this package's tests and examples; binaries elsewhere that link
    // flux-voice (the desktop app) pass the same flag from their build.rs.
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if os == "macos" || os == "ios" {
        println!("cargo:rustc-link-arg=-ObjC");
    }
}
