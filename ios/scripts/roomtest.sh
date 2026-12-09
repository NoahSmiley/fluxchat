#!/bin/sh
# The room interop test: the iPhone app in a simulator in a call with the desktop's side (the
# desktop's own call encryption and the LiveKit JS client, in headless Chrome), through a private
# LiveKit and flux-server on this Mac, for what a call holds besides voices:
#
# - Streams. dana shares her screen as the desktop's native stream does (`<userId>-stream`, her
#   own screen key, H.264, with sound); the phone lists her, watches her and decodes the picture
#   she sends (each quarter's colour) and her stream's tone. A member whose share is keyed wrong, a
#   member sharing in clear, someone outside the call, and two identities a server could inject (one
#   encrypted with keys of its own, one in clear) are never shown and never heard: nothing of theirs
#   is subscribed to, or a check subscription never opens.
# - Music. A Jellyfin of the harness's own serves three tones; the phone searches, plays, queues,
#   pauses, skips and removes from its screens, each change checked on the server, and dana's
#   changes reach the phone. The phone's player follows the room's timeline in server time and
#   decodes the tone of the track that plays.
# - Soundboard. A tap on the phone plays dana's sound for the room; one dana plays reaches the phone.
#
# Prints failures=0 when all of it passes.
#
#   FLUX_SERVER_BIN=/path/to/flux-server ios/scripts/roomtest.sh
#   FLUX_SERVER_BIN=... ios/scripts/roomtest.sh stack    # the stack alone, until interrupted
#
# Silent: the app's call has no audio device (CallProbe.swift), its music and sounds play at volume
# 0 with -FluxSilent (the music's tap reads them and silences what it read), Chrome runs with
# --mute-audio. Its own ports, apart from voicetest.sh's and a development stack's: flux-server
# 5280, the harness 5282, its Jellyfin 5283, LiveKit 7905 (TCP 7906, UDP 50300-50360), on 127.0.0.1.
#
# FLUX_IOS_BUILD, FLUX_SIMULATOR, FLUX_NODE_MODULES, FLUX_CHROME, FLUX_VOICE_NO_GENERATE: as
# voicetest.sh.
set -u

here=$(cd "$(dirname "$0")" && pwd)
ios=$(cd "$here/.." && pwd)
root=$(cd "$ios/.." && pwd)
build=${FLUX_IOS_BUILD:-$ios/build}
dir="$build/room"
: "${FLUX_SERVER_BIN:?set FLUX_SERVER_BIN to a built flux-server}"
mode=${1:-test}

flux_port=5280
harness_port=5282
jellyfin_port=5283
lk_port=7905
lk_tcp=7906
lk_key=fluxdevkey
lk_secret=fluxdevsecret_that_is_at_least_32chars_long

for p in $flux_port $harness_port $jellyfin_port $lk_port $lk_tcp; do
  if lsof -nP -iTCP:$p -sTCP:LISTEN >/dev/null 2>&1; then
    echo "port $p is in use; is another roomtest running?"
    echo "failures=1"
    exit 1
  fi
done
command -v ffmpeg >/dev/null || { echo "the test's music needs ffmpeg"; echo "failures=1"; exit 1; }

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
  # Only what this script started, by PID. LiveKit drains its rooms before it goes: the next run
  # needs its ports, so it is waited for (and stopped hard after 10 s).
  for pid in $pids; do kill "$pid" 2>/dev/null; done
  for _ in $(seq 1 50); do
    alive=""
    for pid in $pids; do kill -0 "$pid" 2>/dev/null && alive="$alive $pid"; done
    [ -z "$alive" ] && break
    sleep 0.2
  done
  for pid in $alive; do kill -9 "$pid" 2>/dev/null; done
  if [ -n "$made" ]; then
    xcrun simctl shutdown "$made" 2>/dev/null
    xcrun simctl delete "$made"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

sed -e "s/^port: 7880/port: $lk_port/" \
  -e "s/port_range_start: 50000/port_range_start: 50300/" \
  -e "s/port_range_end: 50060/port_range_end: 50360/" \
  -e "s/tcp_port: 7881/tcp_port: $lk_tcp/" \
  -e "s/use_external_ip: true/use_external_ip: false\\
  node_ip: 127.0.0.1/" \
  "$root/livekit-server/livekit.yaml" >"$dir/livekit.yaml"
livekit-server --config "$dir/livekit.yaml" --bind 127.0.0.1 >"$dir/livekit.log" 2>&1 &
pids="$pids $!"

# The harness first: its Jellyfin must answer before the server reads the library at its start.
FLUX_SERVER=http://127.0.0.1:$flux_port HARNESS_PORT=$harness_port JELLYFIN_PORT=$jellyfin_port OUT="$dir" \
  LIVEKIT_URL=ws://127.0.0.1:$lk_port LIVEKIT_KEY=$lk_key LIVEKIT_SECRET=$lk_secret \
  FLUX_NODE_MODULES=${FLUX_NODE_MODULES:-$root/node_modules} \
  node "$here/room-interop/harness.mjs" >"$dir/harness.log" 2>&1 &
pids="$pids $!"
for _ in $(seq 1 150); do
  [ -f "$dir/jellyfin.ready" ] && break
  sleep 0.2
done

env HOST=127.0.0.1 PORT=$flux_port PUBLIC_URL=http://127.0.0.1:$flux_port \
  DATABASE_PATH="$dir/flux.db" UPLOAD_DIR="$dir/uploads" \
  BETTER_AUTH_SECRET=test-ios-room ATHION_URL=http://127.0.0.1:5281 \
  LIVEKIT_URL=ws://127.0.0.1:$lk_port LIVEKIT_API_KEY=$lk_key LIVEKIT_API_SECRET=$lk_secret \
  JELLYFIN_URL=http://127.0.0.1:$jellyfin_port JELLYFIN_TOKEN=room-test-jellyfin-token \
  FFMPEG="$(command -v ffmpeg)" YT_DLP="$dir/yt-dlp" \
  CORS_ORIGINS=http://127.0.0.1:$harness_port \
  RUST_LOG=${RUST_LOG:-info} "$FLUX_SERVER_BIN" >"$dir/server.log" 2>&1 &
pids="$pids $!"
for _ in $(seq 1 150); do
  curl -fsS "http://127.0.0.1:$harness_port/setup" >/dev/null 2>&1 && break
  sleep 0.2
done
if ! curl -fsS "http://127.0.0.1:$harness_port/setup" >/dev/null 2>&1; then
  echo "the harness didn't start; see $dir/harness.log"
  tail -5 "$dir/harness.log"
  echo "failures=1"
  exit 1
fi
[ -f "$dir/chrome.pid" ] && pids="$pids $(cat "$dir/chrome.pid")"

if [ "$mode" = stack ]; then
  echo "flux-server http://127.0.0.1:$flux_port, harness http://127.0.0.1:$harness_port, LiveKit ws://127.0.0.1:$lk_port (data in $dir)"
  while :; do sleep 3600; done
fi

simulator=${FLUX_SIMULATOR:-}
if [ -z "$simulator" ]; then
  simulator=$(xcrun simctl create "Flux roomtest" com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro-Max com.apple.CoreSimulator.SimRuntime.iOS-26-2)
  made=$simulator
fi
xcrun simctl boot "$simulator" 2>/dev/null || true
xcrun simctl spawn "$simulator" defaults write com.apple.preferences.sounds keyboard -bool NO
xcrun simctl spawn "$simulator" defaults write com.apple.preferences.sounds lock-sound -bool NO
xcrun simctl privacy "$simulator" grant microphone me.athion.flux 2>/dev/null || true

echo "== Streams, music and sounds in a call with the desktop"
rm -rf "$build/room.xcresult"
TEST_RUNNER_FLUX_TEST_SERVER=http://127.0.0.1:$flux_port TEST_RUNNER_FLUX_ROOM_HARNESS=http://127.0.0.1:$harness_port \
  xcodebuild -project "$ios/Flux.xcodeproj" -scheme Flux -destination "id=$simulator" \
  -derivedDataPath "$build/DerivedData" -resultBundlePath "$build/room.xcresult" \
  -only-testing:FluxUITests/RoomMediaUITests COMPILER_INDEX_STORE_ENABLE=NO test >"$build/room.log" 2>&1
passed=$(grep -c "^Test Case .* passed" "$build/room.log")
failed=$(grep -c "^Test Case .* failed" "$build/room.log")
echo "$passed passed, $failed failed"
if grep -q "TEST SUCCEEDED" "$build/room.log" && [ "$passed" -gt 0 ] && [ "$failed" -eq 0 ]; then
  failures=0
else
  [ "$failed" -gt 0 ] || failed=1
  failures=$failed
  grep -E "error: -\[|error:" "$build/room.log" | head -10
fi
echo "failures=$failures"
[ "$failures" -eq 0 ]
