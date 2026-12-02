#!/usr/bin/env bash
# Builds local noisy-speech test material (macOS): speech from `say`,
# converted to 48 kHz mono WAV, then mixed by flux-audio-bench with
# synthetic noises (pink, hum, keyboard-like clicks, a mix of all three).
# Output stays outside git; pass a directory.
#
# Usage: make-test-material.sh <out_dir> [path/to/flux-audio-bench]
set -euo pipefail

OUT="${1:?usage: make-test-material.sh <out_dir> [flux-audio-bench]}"
BENCH="${2:-flux-audio-bench}"
mkdir -p "$OUT/clean" "$OUT/noisy"

say_wav() {
  local voice="$1" name="$2" text="$3"
  local aiff="$OUT/clean/$name.aiff"
  say -v "$voice" -o "$aiff" "$text"
  afconvert -f WAVE -d LEI16@48000 -c 1 "$aiff" "$OUT/clean/$name.wav"
  rm -f "$aiff"
}

say_wav Samantha female "The quick brown fox jumps over the lazy dog. Can you hear me clearly now, or is the background noise still coming through?"
say_wav Daniel male "Testing the voice engine on a busy desk. One two three four. Keyboard, fan and mains hum should all disappear."

for speech in "$OUT"/clean/*.wav; do
  base="$(basename "$speech" .wav)"
  for noise in pink hum clicks mixed; do
    for snr in 0 10; do
      "$BENCH" mix --speech "$speech" --noise "$noise" --snr "$snr" -o "$OUT/noisy/${base}_${noise}_${snr}dB.wav"
    done
  done
done
echo "Test material in $OUT/noisy (group field 2 = noise type)"
