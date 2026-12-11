#!/bin/sh
# The voice interop test: the iPhone app in a simulator in a call with the desktop's side (the
# desktop's own call encryption and the LiveKit JS client, in headless Chrome), through a private
# LiveKit and flux-server on this Mac. Each side must hear the other's tone, through every change
# of the call's keys, and the ones without the call's keys (in the LiveKit room on a token, with
# keys of their own or none) must hear nothing of it; a microphone sent in clear is never played.
# Mute, deafen, leave and joining again are checked from the app's call bar. The phone reaches
# flux-server through a server that lies on command (voice-interop/liar.mjs), and the harness
# plays the rest of a malicious server through LiveKit: it injects tracks, puts cleartext (with and
# without LiveKit's trailers) on a member's track, and forges a member's frames under a key a
# departed member kept. A second phase runs a server whose tokens last 20 s and whose sweep runs
# every 3 s: the call must outlive its token, a gateway drop, the app going to the background and
# LiveKit restarting; the sweeps must leave the phone alone; a hidden listener must be flagged and
# stay flagged; withheld executes with churning epochs must not keep the phone on an old key; the
# server taking the phone out of LiveKit must end its call, and a token under someone else's
# identity must not be used. Prints failures=0 when all of it passes.
#
#   FLUX_SERVER_BIN=/path/to/flux-server ios/scripts/voicetest.sh
#   FLUX_SERVER_BIN=... ios/scripts/voicetest.sh stack    # the stack alone, until interrupted
#
# Silent: the app runs its call with no audio device (CallProbe.swift), Chrome with --mute-audio.
# Nothing touches the ports of a development stack: flux-server 5270, the harness 5272, the lying
# server 5273, LiveKit 7895 (TCP 7896, UDP 50200-50260), Athion's address 5271 (nothing listens),
# all on 127.0.0.1. FLUX_VOICE_PORTS moves the whole set, so a run can go beside another:
# "server harness liar livekit livekit-tcp udp-start udp-end athion", e.g.
# "6270 6272 6273 8895 8896 51200 51260 6271". A port already taken fails the run.
#
# FLUX_IOS_BUILD    where builds, results and the stack's data go (default ios/build)
# FLUX_SIMULATOR    a simulator to use; without it one is made for the run and deleted after
# FLUX_NODE_MODULES the desktop's node_modules (default the repo's), for livekit-client and esbuild
# FLUX_CHROME       Chrome or Chromium (default Google Chrome)
# FLUX_VOICE_NO_GENERATE  skip xcodegen and the protocol core's build (selftest.sh has done both)
# FLUX_VOICE_PHASES the phases to run (default "default fast")
set -u

here=$(cd "$(dirname "$0")" && pwd)
ios=$(cd "$here/.." && pwd)
root=$(cd "$ios/.." && pwd)
build=${FLUX_IOS_BUILD:-$ios/build}
dir="$build/voice"
: "${FLUX_SERVER_BIN:?set FLUX_SERVER_BIN to a built flux-server}"

# shellcheck disable=SC2086
set -- ${FLUX_VOICE_PORTS:-5270 5272 5273 7895 7896 50200 50260 5271} "$@"
flux_port=$1 harness_port=$2 liar_port=$3 lk_port=$4 lk_tcp=$5 udp_start=$6 udp_end=$7 athion_port=$8
shift 8
mode=${1:-test}

for p in $flux_port $harness_port $liar_port $lk_port $lk_tcp $athion_port; do
  if lsof -nP -iTCP:$p -sTCP:LISTEN >/dev/null 2>&1; then
    echo "port $p is in use; is another voicetest running?"
    echo "failures=1"
    exit 1
  fi
done
if lsof -nP -iUDP:$udp_start-$udp_end >/dev/null 2>&1; then
  echo "UDP ports $udp_start-$udp_end are in use; is another voicetest running?"
  echo "failures=1"
  exit 1
fi

if [ -z "${FLUX_VOICE_NO_GENERATE:-}" ]; then
  "$here/build-e2ee.sh" || { echo "failures=1"; exit 1; }
  (cd "$ios" && xcodegen generate --quiet) || { echo "xcodegen failed"; echo "failures=1"; exit 1; }
fi

rm -rf "$dir"
mkdir -p "$dir"
pids=""
made=""
# Only what this script started, by PID. LiveKit drains on a TERM, waiting for its rooms to
# empty; whatever is still up after 5 seconds is stopped, so the ports are free for the next run.
stop_all() {
  curl -fsS -X POST "http://127.0.0.1:$harness_port/quit" >/dev/null 2>&1
  sleep 0.5
  for file in "$dir"/*/livekit.pid "$dir"/*/chrome.pid; do
    [ -f "$file" ] && pids="$pids $(cat "$file")" && rm -f "$file"
  done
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
  pids=""
}
cleanup() {
  stop_all
  if [ -n "$made" ]; then
    xcrun simctl shutdown "$made" 2>/dev/null
    xcrun simctl delete "$made"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# LiveKit as the repo runs it (the same codecs: plain Opus, no audio/red), on this run's ports.
# The harness runs it, so it can restart it in the middle of a call.
sed -e "s/^port: 7880/port: $lk_port/" \
  -e "s/port_range_start: 50000/port_range_start: $udp_start/" \
  -e "s/port_range_end: 50060/port_range_end: $udp_end/" \
  -e "s/tcp_port: 7881/tcp_port: $lk_tcp/" \
  -e "s/use_external_ip: true/use_external_ip: false\\
  node_ip: 127.0.0.1/" \
  "$root/livekit-server/livekit.yaml" >"$dir/livekit.yaml"

# One stack: a fresh flux-server (with `$@` in its environment), its own data, and the harness
# with LiveKit and Chrome. Its files in $dir/<phase>.
start_stack() {
  phase=$1
  shift
  data="$dir/$phase"
  mkdir -p "$data/uploads"
  env HOST=127.0.0.1 PORT=$flux_port PUBLIC_URL=http://127.0.0.1:$flux_port \
    DATABASE_PATH="$data/flux.db" UPLOAD_DIR="$data/uploads" \
    BETTER_AUTH_SECRET=test-ios-voice ATHION_URL=http://127.0.0.1:$athion_port \
    LIVEKIT_URL=ws://127.0.0.1:$lk_port LIVEKIT_API_KEY=fluxdevkey \
    LIVEKIT_API_SECRET=fluxdevsecret_that_is_at_least_32chars_long \
    CORS_ORIGINS=http://127.0.0.1:$harness_port \
    RUST_LOG=${RUST_LOG:-info} "$@" "$FLUX_SERVER_BIN" >"$data/server.log" 2>&1 &
  pids="$pids $!"
  for _ in $(seq 1 50); do
    curl -fsS "http://127.0.0.1:$flux_port/api/auth/get-session" >/dev/null 2>&1 && break
    sleep 0.2
  done
  FLUX_SERVER=http://127.0.0.1:$flux_port HARNESS_PORT=$harness_port OUT="$data" LIVEKIT_HTTP=http://127.0.0.1:$lk_port \
    FLUX_LIVEKIT_CONFIG="$dir/livekit.yaml" FLUX_VOICE_PHASE=$phase LIAR_PORT=$liar_port \
    FLUX_NODE_MODULES=${FLUX_NODE_MODULES:-$root/node_modules} \
    node "$here/voice-interop/harness.mjs" >"$data/harness.log" 2>&1 &
  pids="$pids $!"
  for _ in $(seq 1 100); do
    curl -fsS "http://127.0.0.1:$harness_port/setup" >/dev/null 2>&1 && return 0
    sleep 0.2
  done
  echo "the harness didn't start; see $data/harness.log"
  tail -5 "$data/harness.log"
  return 1
}

if [ "$mode" = stack ]; then
  start_stack default || { echo "failures=1"; exit 1; }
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

failures=0
# One phase: a stack, then the UI tests that are the phase's (names separated by spaces).
run_phase() {
  phase=$1
  only=""
  for test in $2; do only="$only -only-testing:FluxUITests/VoiceCallTests/$test"; done
  shift 2
  echo "== Voice calls with the desktop's encryption ($phase)"
  if ! start_stack "$phase" "$@"; then
    failures=$((failures + 1))
    return
  fi
  rm -rf "$build/voice-$phase.xcresult"
  TEST_RUNNER_FLUX_TEST_SERVER=http://127.0.0.1:$flux_port TEST_RUNNER_FLUX_VOICE_HARNESS=http://127.0.0.1:$harness_port \
    xcodebuild -project "$ios/Flux.xcodeproj" -scheme Flux -destination "id=$simulator" \
    -derivedDataPath "$build/DerivedData" -resultBundlePath "$build/voice-$phase.xcresult" \
    $only COMPILER_INDEX_STORE_ENABLE=NO test >"$build/voice-$phase.log" 2>&1
  passed=$(grep -c "^Test Case .* passed" "$build/voice-$phase.log")
  failed=$(grep -c "^Test Case .* failed" "$build/voice-$phase.log")
  echo "$passed passed, $failed failed"
  if ! grep -q "TEST SUCCEEDED" "$build/voice-$phase.log" || [ "$passed" -eq 0 ] || [ "$failed" -gt 0 ]; then
    [ "$failed" -gt 0 ] || failed=1
    failures=$((failures + failed))
    grep -E "error: -\[|error:" "$build/voice-$phase.log" | head -10
  fi
  stop_all
}

# The call with the server's own settings, a room opened on the phone (Create room in the
# channel menu, RoomOpeningTests.swift) and the call left from each place its bar shows, the
# channel menu open on Home among them (CallLeavingTests.swift), and the call's stage with the
# desktop's side in it (StageCallTests.swift); then a call that outlives its tokens, LiveKit's restart
# and the server's sweeps: tokens last 20 s, the sweep runs every 3 s from the start (test
# deployments only, crates/server/src/config.rs).
phases=" ${FLUX_VOICE_PHASES:-default fast} "
case $phases in *" default "*) run_phase default "testACallWithTheDesktopIsEncryptedBothWays testARoomOpenedOnThePhoneHasItsCall testLeavingACallFromEveryScreen testTheCallsStage" ;; esac
case $phases in *" fast "*) run_phase fast testALongCallOutlivesItsTokenAndTheSweep \
  FLUX_TEST_VOICE_TOKEN_TTL_SECS=20 FLUX_TEST_VOICE_SWEEP_SECS=3 FLUX_TEST_VOICE_SWEEP_GRACE_SECS=0 ;; esac
echo "failures=$failures"
[ "$failures" -eq 0 ]
