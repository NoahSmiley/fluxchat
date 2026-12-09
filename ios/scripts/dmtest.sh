#!/bin/sh
# The DM interop test: the iPhone app in a simulator, end to end encrypted direct messages with
# desktop computers running the desktop's own DM code (ios/scripts/dm-interop: the real
# src/stores/crypto.ts and src/lib/dm-keys on Node), through a private flux-server and fake Athion
# on this Mac. The app's UI tests (FluxUITests/DMTests) drive the desktops through the harness's
# control API (ios/scripts/dm-interop/harness.mjs). Prints failures=0 when all of it passes.
#
#   FLUX_SERVER_BIN=/path/to/flux-server ios/scripts/dmtest.sh
#   FLUX_SERVER_BIN=... ios/scripts/dmtest.sh stack    # the stack alone, until interrupted
#   FLUX_SERVER_BIN=... ios/scripts/dmtest.sh check    # the stack and the harness's own check:
#                                                      # two desktop peers, no simulator
#
# Silent: nothing here plays a sound (the app runs its UI tests with -FluxSilent, the simulator
# without keyboard clicks or the lock sound). Nothing touches the ports of a development stack or
# of the voice test: flux-server 5390, the fake Athion 5391, the harness 5392, all on 127.0.0.1.
#
# FLUX_IOS_BUILD    where builds, results and the stack's data go (default ios/build)
# FLUX_SIMULATOR    a simulator to use; without it one is made for the run and deleted after
# FLUX_NODE_MODULES the desktop's node_modules (default the repo's), for esbuild, hash-wasm,
#                   fake-indexeddb and zustand
# FLUX_DM_NO_GENERATE  skip xcodegen and the protocol core's build (selftest.sh has done both)
set -u

here=$(cd "$(dirname "$0")" && pwd)
ios=$(cd "$here/.." && pwd)
root=$(cd "$ios/.." && pwd)
build=${FLUX_IOS_BUILD:-$ios/build}
dir="$build/dm"
: "${FLUX_SERVER_BIN:?set FLUX_SERVER_BIN to a built flux-server}"
mode=${1:-test}
node_modules=${FLUX_NODE_MODULES:-$root/node_modules}

flux_port=5390
athion_port=5391
harness_port=5392
# What the fake Athion knows this server by, as Athion knows Flux's (IDE_APP_SECRET_FLUX).
app_secret=test-ios-dm-athion-app-secret

for p in $flux_port $athion_port $harness_port; do
  if lsof -nP -iTCP:$p -sTCP:LISTEN >/dev/null 2>&1; then
    echo "port $p is in use; is another dmtest running?"
    echo "failures=1"
    exit 1
  fi
done

if [ "$mode" != check ] && [ -z "${FLUX_DM_NO_GENERATE:-}" ]; then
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
  # Only what this script started, by PID.
  for pid in $pids; do kill "$pid" 2>/dev/null; done
  if [ -n "$made" ]; then
    xcrun simctl shutdown "$made" 2>/dev/null
    xcrun simctl delete "$made"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

PORT=$athion_port ATHION_APP_SECRET=$app_secret FLUX_NODE_MODULES=$node_modules \
  node "$here/fake-athion.mjs" >"$dir/athion.log" 2>&1 &
pids="$pids $!"

# A `test-` secret turns on test-signup (the phone's sign-in) and test-reauth; the app secret
# turns on the Athion password's routes, which go to the fake Athion.
env HOST=127.0.0.1 PORT=$flux_port PUBLIC_URL=http://127.0.0.1:$flux_port \
  DATABASE_PATH="$dir/flux.db" UPLOAD_DIR="$dir/uploads" \
  BETTER_AUTH_SECRET=test-ios-dm ATHION_URL=http://127.0.0.1:$athion_port ATHION_APP_SECRET=$app_secret \
  RUST_LOG=${RUST_LOG:-info} "$FLUX_SERVER_BIN" >"$dir/server.log" 2>&1 &
pids="$pids $!"
for _ in $(seq 1 50); do
  curl -fsS "http://127.0.0.1:$flux_port/api/auth/get-session" >/dev/null 2>&1 && break
  sleep 0.2
done
if ! curl -fsS "http://127.0.0.1:$flux_port/api/auth/get-session" >/dev/null 2>&1; then
  echo "flux-server didn't start; see $dir/server.log"
  tail -5 "$dir/server.log"
  echo "failures=1"
  exit 1
fi

FLUX_SERVER=http://127.0.0.1:$flux_port ATHION_URL=http://127.0.0.1:$athion_port HARNESS_PORT=$harness_port \
  FLUX_DB="$dir/flux.db" OUT="$dir" FLUX_NODE_MODULES=$node_modules \
  node "$here/dm-interop/harness.mjs" >"$dir/harness.log" 2>&1 &
pids="$pids $!"
for _ in $(seq 1 150); do
  curl -fsS "http://127.0.0.1:$harness_port/health" >/dev/null 2>&1 && break
  sleep 0.2
done
if ! curl -fsS "http://127.0.0.1:$harness_port/health" >/dev/null 2>&1; then
  echo "the harness didn't start; see $dir/harness.log"
  tail -5 "$dir/harness.log"
  echo "failures=1"
  exit 1
fi

case "$mode" in
stack)
  echo "flux-server http://127.0.0.1:$flux_port, fake Athion http://127.0.0.1:$athion_port, harness http://127.0.0.1:$harness_port (data in $dir)"
  while :; do sleep 3600; done
  ;;
check)
  echo "== DMs between two desktop peers, through the harness"
  HARNESS=http://127.0.0.1:$harness_port FLUX_SERVER=http://127.0.0.1:$flux_port ATHION_URL=http://127.0.0.1:$athion_port \
    node "$here/dm-interop/check.mjs" 2>&1 | tee "$dir/check.out"
  failures=$(sed -n 's/^failures=//p' "$dir/check.out" | tail -1)
  [ -n "$failures" ] || { echo "failures=1"; failures=1; }
  [ "$failures" -eq 0 ]
  exit
  ;;
esac

simulator=${FLUX_SIMULATOR:-}
if [ -z "$simulator" ]; then
  simulator=$(xcrun simctl create "Flux dmtest" com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro com.apple.CoreSimulator.SimRuntime.iOS-26-2)
  made=$simulator
fi
xcrun simctl boot "$simulator" 2>/dev/null || true
xcrun simctl spawn "$simulator" defaults write com.apple.preferences.sounds keyboard -bool NO
xcrun simctl spawn "$simulator" defaults write com.apple.preferences.sounds lock-sound -bool NO

echo "== The phone's DM keys in FluxKit: every DM suite, LiveDMTests through this stack's server"
# Here, not on selftest's dev stack: their key backups and sign-ups would crowd the other live
# suites' writes there (SQLite takes one writer at a time). Every DM suite runs, and none may be
# skipped or disabled: a check that doesn't run isn't a pass.
dm_unit=0
FLUX_DM_TEST_SERVER=http://127.0.0.1:$flux_port FLUX_NODE_MODULES=$node_modules \
  swift test --package-path "$ios/FluxKit" --scratch-path "$build/spm" \
  --filter 'DM|Password' >"$build/dm-swift.log" 2>&1
skipped=$(grep -cE "^➜ (Suite|Test) .* skipped" "$build/dm-swift.log")
if grep -qE "Test run with [1-9][0-9]* tests? .*passed" "$build/dm-swift.log" && [ "$skipped" -eq 0 ]; then
  grep "Test run with" "$build/dm-swift.log"
else
  grep -E "✘|error:|^➜ .* skipped" "$build/dm-swift.log" | head -10
  dm_unit=$(( $(grep -c "✘ Test .* failed" "$build/dm-swift.log") + skipped ))
  [ "$dm_unit" -eq 0 ] && dm_unit=1
fi

echo "== Direct messages with the desktop's encryption"
rm -rf "$build/dm.xcresult"
TEST_RUNNER_FLUX_TEST_SERVER=http://127.0.0.1:$flux_port TEST_RUNNER_FLUX_DM_HARNESS=http://127.0.0.1:$harness_port \
  xcodebuild -project "$ios/Flux.xcodeproj" -scheme Flux -destination "id=$simulator" \
  -derivedDataPath "$build/DerivedData" -resultBundlePath "$build/dm.xcresult" \
  -only-testing:FluxUITests/DMTests COMPILER_INDEX_STORE_ENABLE=NO test >"$build/dm.log" 2>&1
passed=$(grep -c "^Test Case .* passed" "$build/dm.log")
failed=$(grep -c "^Test Case .* failed" "$build/dm.log")
# XCTSkip (no harness, say) is a failure here too.
failed=$((failed + $(grep -c "^Test Case .* skipped" "$build/dm.log")))
echo "$passed passed, $failed failed"
if grep -q "TEST SUCCEEDED" "$build/dm.log" && [ "$passed" -gt 0 ] && [ "$failed" -eq 0 ]; then
  failures=0
else
  [ "$failed" -gt 0 ] || failed=1
  failures=$failed
  grep -E "error: -\[|error:" "$build/dm.log" | head -10
fi
failures=$((failures + dm_unit))
echo "failures=$failures"
[ "$failures" -eq 0 ]
