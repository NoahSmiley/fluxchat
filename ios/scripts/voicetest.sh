#!/bin/sh
# The voice interop test: the iPhone app in a simulator in a call with the desktop's side (the
# desktop's own call encryption and the LiveKit JS client, in headless Chrome), through a private
# LiveKit and flux-server on this Mac. Each side must hear the other's tone, through every change
# of the call's keys, and the ones without the call's keys (in the LiveKit room on a token, with
# keys of their own or none) must hear nothing of it; a microphone sent in clear is never played.
# Mute, deafen, leave and joining again are checked from the app's call bar. Prints failures=0
# when all of it passes.
#
#   FLUX_SERVER_BIN=/path/to/flux-server ios/scripts/voicetest.sh
#   FLUX_SERVER_BIN=... ios/scripts/voicetest.sh stack    # the stack alone, until interrupted
#
# Silent: the app runs its call with no audio device (CallProbe.swift), Chrome with --mute-audio.
# Nothing touches the ports of a development stack: flux-server 5270, the harness 5272, LiveKit
# 7895 (TCP 7896, UDP 50200-50260), all on 127.0.0.1.
#
# FLUX_IOS_BUILD    where builds, results and the stack's data go (default ios/build)
# FLUX_SIMULATOR    a simulator to use; without it one is made for the run and deleted after
# FLUX_NODE_MODULES the desktop's node_modules (default the repo's), for livekit-client and esbuild
# FLUX_CHROME       Chrome or Chromium (default Google Chrome)
# FLUX_VOICE_NO_GENERATE  skip xcodegen and the protocol core's build (selftest.sh has done both)
set -u

here=$(cd "$(dirname "$0")" && pwd)
ios=$(cd "$here/.." && pwd)
root=$(cd "$ios/.." && pwd)
build=${FLUX_IOS_BUILD:-$ios/build}
dir="$build/voice"
: "${FLUX_SERVER_BIN:?set FLUX_SERVER_BIN to a built flux-server}"
mode=${1:-test}

flux_port=5270
harness_port=5272
lk_port=7895
lk_tcp=7896

for p in $flux_port $harness_port $lk_port $lk_tcp; do
  if lsof -nP -iTCP:$p -sTCP:LISTEN >/dev/null 2>&1; then
    echo "port $p is in use; is another voicetest running?"
    echo "failures=1"
    exit 1
  fi
done

if [ -z "${FLUX_VOICE_NO_GENERATE:-}" ]; then
  "$here/build-e2ee.sh" || { echo "failures=1"; exit 1; }
  (cd "$ios" && xcodegen generate --quiet) || { echo "xcodegen failed"; echo "failures=1"; exit 1; }
fi

rm -rf "$dir"
mkdir -p "$dir/uploads"
pids=""
made=""
cleanup() {
  curl -fsS -X POST "http://127.0.0.1:$harness_port/quit" >/dev/null 2>&1
  sleep 0.5
  # Only what this script started, by PID. LiveKit drains on a TERM, waiting for its rooms to
  # empty; whatever is still up after 5 seconds is stopped, so the ports are free for the next run.
  for pid in $pids; do kill "$pid" 2>/dev/null; done
  alive=$pids
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    still=""
    for pid in $alive; do kill -0 "$pid" 2>/dev/null && still="$still $pid"; done
    alive=$still
    [ -z "$alive" ] && break
    sleep 0.5
  done
  for pid in $alive; do kill -9 "$pid" 2>/dev/null; done
  if [ -n "$made" ]; then
    xcrun simctl shutdown "$made" 2>/dev/null
    xcrun simctl delete "$made"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# LiveKit as the repo runs it (the same codecs: plain Opus, no audio/red), on this run's ports.
sed -e "s/^port: 7880/port: $lk_port/" \
  -e "s/port_range_start: 50000/port_range_start: 50200/" \
  -e "s/port_range_end: 50060/port_range_end: 50260/" \
  -e "s/tcp_port: 7881/tcp_port: $lk_tcp/" \
  -e "s/use_external_ip: true/use_external_ip: false\\
  node_ip: 127.0.0.1/" \
  "$root/livekit-server/livekit.yaml" >"$dir/livekit.yaml"
livekit-server --config "$dir/livekit.yaml" --bind 127.0.0.1 >"$dir/livekit.log" 2>&1 &
pids="$pids $!"

env HOST=127.0.0.1 PORT=$flux_port PUBLIC_URL=http://127.0.0.1:$flux_port \
  DATABASE_PATH="$dir/flux.db" UPLOAD_DIR="$dir/uploads" \
  BETTER_AUTH_SECRET=test-ios-voice ATHION_URL=http://127.0.0.1:5271 \
  LIVEKIT_URL=ws://127.0.0.1:$lk_port LIVEKIT_API_KEY=fluxdevkey \
  LIVEKIT_API_SECRET=fluxdevsecret_that_is_at_least_32chars_long \
  CORS_ORIGINS=http://127.0.0.1:$harness_port \
  RUST_LOG=${RUST_LOG:-info} "$FLUX_SERVER_BIN" >"$dir/server.log" 2>&1 &
pids="$pids $!"
for _ in $(seq 1 50); do
  curl -fsS "http://127.0.0.1:$flux_port/api/auth/get-session" >/dev/null 2>&1 && break
  sleep 0.2
done

FLUX_SERVER=http://127.0.0.1:$flux_port HARNESS_PORT=$harness_port OUT="$dir" LIVEKIT_HTTP=http://127.0.0.1:$lk_port \
  FLUX_NODE_MODULES=${FLUX_NODE_MODULES:-$root/node_modules} \
  node "$here/voice-interop/harness.mjs" >"$dir/harness.log" 2>&1 &
pids="$pids $!"
for _ in $(seq 1 100); do
  curl -fsS "http://127.0.0.1:$harness_port/setup" >/dev/null 2>&1 && break
  sleep 0.2
done
if ! curl -fsS "http://127.0.0.1:$harness_port/setup" >/dev/null 2>&1; then
  echo "the harness didn't start; see $dir/harness.log"
  tail -5 "$dir/harness.log"
  echo "failures=1"
  exit 1
fi
# The chrome the harness started, so it goes too if the harness doesn't stop it.
[ -f "$dir/chrome.pid" ] && pids="$pids $(cat "$dir/chrome.pid")"

if [ "$mode" = stack ]; then
  echo "flux-server http://127.0.0.1:$flux_port, harness http://127.0.0.1:$harness_port, LiveKit ws://127.0.0.1:$lk_port (data in $dir)"
  while :; do sleep 3600; done
fi

simulator=${FLUX_SIMULATOR:-}
if [ -z "$simulator" ]; then
  simulator=$(xcrun simctl create "Flux voicetest" com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro com.apple.CoreSimulator.SimRuntime.iOS-26-2)
  made=$simulator
fi
xcrun simctl boot "$simulator" 2>/dev/null || true
xcrun simctl spawn "$simulator" defaults write com.apple.preferences.sounds keyboard -bool NO
xcrun simctl spawn "$simulator" defaults write com.apple.preferences.sounds lock-sound -bool NO
# The call asks for the microphone once; the test's call never opens it (no audio device).
xcrun simctl privacy "$simulator" grant microphone me.athion.flux 2>/dev/null || true

echo "== Voice calls with the desktop's encryption"
rm -rf "$build/voice.xcresult"
TEST_RUNNER_FLUX_TEST_SERVER=http://127.0.0.1:$flux_port TEST_RUNNER_FLUX_VOICE_HARNESS=http://127.0.0.1:$harness_port \
  xcodebuild -project "$ios/Flux.xcodeproj" -scheme Flux -destination "id=$simulator" \
  -derivedDataPath "$build/DerivedData" -resultBundlePath "$build/voice.xcresult" \
  -only-testing:FluxUITests/VoiceCallTests COMPILER_INDEX_STORE_ENABLE=NO test >"$build/voice.log" 2>&1
passed=$(grep -c "^Test Case .* passed" "$build/voice.log")
failed=$(grep -c "^Test Case .* failed" "$build/voice.log")
echo "$passed passed, $failed failed"
if grep -q "TEST SUCCEEDED" "$build/voice.log" && [ "$passed" -gt 0 ] && [ "$failed" -eq 0 ]; then
  failures=0
else
  [ "$failed" -gt 0 ] || failed=1
  failures=$failed
  grep -E "error: -\[|error:" "$build/voice.log" | head -10
fi
echo "failures=$failures"
[ "$failures" -eq 0 ]
