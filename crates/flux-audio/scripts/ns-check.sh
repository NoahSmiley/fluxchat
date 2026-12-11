#!/usr/bin/env bash
# Checks that DPDFNet-2's native paths give tract's output bit for bit, over the 38 DNS5 headset
# clips plus digital silence, a full-scale clipped tone and a microphone's noise floor.
#
#   scripts/ns-check.sh              here: the model alone and the whole capture chain
#                                    (flux-audio's ns_check test), then the model alone again
#                                    with timings (tools/ns-check)
#   scripts/ns-check.sh user@host    on another computer over SSH (Linux or macOS with Rust):
#                                    the model alone with timings, built there from these sources
#
# The weights come from $FLUX_AUDIO_MODELS_DIR (default: src-tauri/resources/models), the clips
# from $FLUX_DNS5_DIR (default: ~/projects/fluxchat-testdata/dns5/V5_dev_testset/Track1_Headset/noisy).
# Exits non-zero on any difference.
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
root="$(cd "$here/../.." && pwd)"
models="${FLUX_AUDIO_MODELS_DIR:-$root/src-tauri/resources/models}"
clips="${FLUX_DNS5_DIR:-$HOME/projects/fluxchat-testdata/dns5/V5_dev_testset/Track1_Headset/noisy}"
export FLUX_AUDIO_MODELS_DIR="$models" FLUX_DNS5_DIR="$clips"

if [[ $# -eq 0 ]]; then
  (cd "$root" && cargo test --release -p flux-audio --test ns_check -- --ignored --nocapture)
  (cd "$here/tools/ns-check" && cargo run --release --quiet)
  exit 0
fi

host="$1"
remote="/tmp/flux-ns-check"
ssh "$host" "mkdir -p $remote/crates/flux-audio $remote/third_party $remote/models/dpdfnet $remote/clips"
rsync -a --delete "$here/src" "$here/tools" "$host:$remote/crates/flux-audio/" --exclude target
rsync -a --delete "$root/third_party/tract-linalg" "$host:$remote/third_party/"
rsync -a "$models/dpdfnet/dpdfnet2_48khz_hr.onnx" "$host:$remote/models/dpdfnet/"
rsync -a --delete "$clips/" "$host:$remote/clips/"
ssh "$host" "cd $remote/crates/flux-audio/tools/ns-check && \
  FLUX_AUDIO_MODELS_DIR=$remote/models FLUX_DNS5_DIR=$remote/clips CARGO_TARGET_DIR=$remote/target \
  cargo run --release --quiet"
echo "(left in $host:$remote; remove it with: ssh $host rm -rf $remote)"
