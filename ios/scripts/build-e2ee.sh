#!/bin/sh
# Builds the call protocol core (crates/flux-e2ee, through crates/flux-e2ee-ffi) for the iPhone
# app: ios/FluxKit/Binaries/FluxE2EEFFI.xcframework, with the phone, the simulator and this Mac (for
# FluxKit's tests with `swift test`). It is the same Rust the desktop app runs as WASM, so the
# phone speaks the call protocol byte for byte as the desktop does.
#
#   ios/scripts/build-e2ee.sh
#
# Not committed: built from the source on each machine. Rebuilt only when the crates, Cargo.lock or
# this script changed (a stamp in the framework records what it was built from). selftest.sh,
# voicetest.sh, install.sh and testflight.sh run it first.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
out="$root/ios/FluxKit/Binaries/FluxE2EEFFI.xcframework"
target_dir=${CARGO_TARGET_DIR:-$root/target}

stamp=$(cat "$here/build-e2ee.sh" "$root/Cargo.lock" \
  $(find "$root/crates/flux-e2ee" "$root/crates/flux-e2ee-ffi" -type f \( -name '*.rs' -o -name '*.toml' -o -name '*.h' -o -name '*.modulemap' \) | sort) |
  shasum -a 256 | cut -d' ' -f1)
if [ -f "$out/stamp" ] && [ "$(cat "$out/stamp")" = "$stamp" ]; then
  exit 0
fi

# The phone's and simulator's slices for the app's iOS 18, the Mac's for FluxKit's macOS 15.
export IPHONEOS_DEPLOYMENT_TARGET=18.0
export MACOSX_DEPLOYMENT_TARGET=15.0
for target in aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios aarch64-apple-darwin; do
  rustup target list --installed | grep -qx "$target" || rustup target add "$target"
  CARGO_TARGET_DIR="$target_dir" cargo build --quiet -p flux-e2ee-ffi --profile ios-release --target "$target"
done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
headers="$work/headers"
mkdir -p "$headers" "$work/simulator"
cp "$root/crates/flux-e2ee-ffi/include/flux_e2ee.h" "$root/crates/flux-e2ee-ffi/include/module.modulemap" "$headers/"
# One simulator slice for both kinds of Mac.
lipo -create "$target_dir/aarch64-apple-ios-sim/ios-release/libflux_e2ee_ffi.a" "$target_dir/x86_64-apple-ios/ios-release/libflux_e2ee_ffi.a" \
  -output "$work/simulator/libflux_e2ee_ffi.a"
rm -rf "$out"
mkdir -p "$(dirname "$out")"
xcodebuild -create-xcframework \
  -library "$target_dir/aarch64-apple-ios/ios-release/libflux_e2ee_ffi.a" -headers "$headers" \
  -library "$work/simulator/libflux_e2ee_ffi.a" -headers "$headers" \
  -library "$target_dir/aarch64-apple-darwin/ios-release/libflux_e2ee_ffi.a" -headers "$headers" \
  -output "$out" >/dev/null
echo "$stamp" >"$out/stamp"
echo "FluxE2EEFFI.xcframework: $(du -sh "$out" | cut -f1)"
