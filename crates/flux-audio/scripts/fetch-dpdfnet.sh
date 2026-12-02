#!/usr/bin/env bash
# Downloads the DPDFNet 48 kHz ONNX models (Apache-2.0, Ceva-IP/DPDFNet on
# Hugging Face) into a models directory, pinned to a fixed revision and
# verified by SHA-256. This is a one-time developer/packaging step: the engine
# never touches the network at runtime, it loads the files from disk.
#
# Usage: fetch-dpdfnet.sh [models_dir]   (default: $FLUX_AUDIO_MODELS_DIR or ./models)
set -euo pipefail

DEST="${1:-${FLUX_AUDIO_MODELS_DIR:-models}}/dpdfnet"
REV="dd6818d00f50c836fed43a6243ebe49116de5964"
BASE="https://huggingface.co/Ceva-IP/DPDFNet/resolve/${REV}/onnx"

mkdir -p "$DEST"
fetch() {
  local name="$1" sha="$2"
  local out="$DEST/$name"
  if [ -f "$out" ] && [ "$(shasum -a 256 "$out" | cut -d' ' -f1)" = "$sha" ]; then
    echo "ok      $out"
    return
  fi
  curl -fL --retry 3 -o "$out.part" "$BASE/$name"
  local got
  got="$(shasum -a 256 "$out.part" | cut -d' ' -f1)"
  if [ "$got" != "$sha" ]; then
    echo "sha256 mismatch for $name: $got" >&2
    rm -f "$out.part"
    exit 1
  fi
  mv "$out.part" "$out"
  echo "fetched $out"
}

fetch dpdfnet2_48khz_hr.onnx 7f0575a5cec0ba4ffd8f8bd657e06d007e4ccdd955d76faab922b9d3291dc14b
fetch dpdfnet8_48khz_hr.onnx 7b3afbb260a08fe9af3d16e3bda992971be1e7e951d1dee7c2d235f5c43f5631
