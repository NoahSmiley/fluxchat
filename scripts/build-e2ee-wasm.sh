#!/usr/bin/env bash
# Builds crates/flux-e2ee to WASM for the webview, into src/lib/e2ee/pkg/. The output is
# committed, so `npm run dev` needs no Rust; run this after changing crates/flux-e2ee and
# commit the result.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"
OUT="$ROOT/src/lib/e2ee/pkg"

rustup target add wasm32-unknown-unknown

# The CLI must be exactly the version of the wasm-bindgen crate in Cargo.lock.
VERSION="$(awk '$0 == "name = \"wasm-bindgen\"" { getline; gsub(/"/, "", $3); print $3; exit }' Cargo.lock)"
if [ -z "$VERSION" ]; then
  echo "wasm-bindgen is not in Cargo.lock" >&2
  exit 1
fi
if [ "$(wasm-bindgen --version 2>/dev/null | awk '{ print $2 }')" != "$VERSION" ]; then
  CARGO_TARGET_DIR="$TARGET_DIR" cargo install wasm-bindgen-cli --version "$VERSION" --locked
fi

CARGO_TARGET_DIR="$TARGET_DIR" cargo build -p flux-e2ee --target wasm32-unknown-unknown --profile wasm-release

mkdir -p "$OUT"
wasm-bindgen --target web --remove-name-section --remove-producers-section --out-dir "$OUT" "$TARGET_DIR/wasm32-unknown-unknown/wasm-release/flux_e2ee.wasm"

# Optional extra shrink when binaryen is installed (the build works without it).
if command -v wasm-opt >/dev/null 2>&1; then
  wasm-opt -Os --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext \
    --enable-mutable-globals -o "$OUT/flux_e2ee_bg.wasm" "$OUT/flux_e2ee_bg.wasm"
fi

echo "flux_e2ee_bg.wasm: $(wc -c < "$OUT/flux_e2ee_bg.wasm" | tr -d ' ') bytes"
