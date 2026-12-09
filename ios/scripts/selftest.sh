#!/bin/sh
# Everything the iPhone app is checked with before it goes on a phone: FluxKit's tests on this Mac
# (the live ones against a fresh private server), then, in a simulator against that server, the
# notification extension's tests (inside the app) and the app's end-to-end UI tests, pushes
# included: the server pushes through the stack's fake Apple service, which hands them to the
# simulator. Last, calls with the desktop's encryption (voicetest.sh, its own private LiveKit and
# server), a call's streams, music and sounds (roomtest.sh, the same), then direct messages
# with desktop computers running the desktop's own DM code (dmtest.sh, its own private server
# and Athion). Prints failures=0 when all of it passes.
#
#   FLUX_SERVER_BIN=/path/to/flux-server ios/scripts/selftest.sh
#
# FLUX_IOS_BUILD   where builds, results and the server's data go (default ios/build)
# FLUX_SIMULATOR   a simulator to use; without it one is made for the run and deleted after
# FLUX_NODE_MODULES, FLUX_CHROME  for the calls (voicetest.sh, roomtest.sh) and the DMs (dmtest.sh)
set -u

here=$(cd "$(dirname "$0")" && pwd)
ios=$(cd "$here/.." && pwd)
build=${FLUX_IOS_BUILD:-$ios/build}
: "${FLUX_SERVER_BIN:?set FLUX_SERVER_BIN to a built flux-server}"
mkdir -p "$build"
failures=0

# The call protocol core FluxKit and the app link (crates/flux-e2ee for the phone).
"$here/build-e2ee.sh" || { echo "the protocol core didn't build"; echo "failures=1"; exit 1; }
(cd "$ios" && xcodegen generate --quiet) || { echo "xcodegen failed"; echo "failures=1"; exit 1; }

made=""
simulator=${FLUX_SIMULATOR:-}
if [ -z "$simulator" ]; then
  simulator=$(xcrun simctl create "Flux selftest" com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro com.apple.CoreSimulator.SimRuntime.iOS-26-2)
  made=$simulator
fi

stack="$build/stack"
cleanup() {
  "$here/devstack.sh" stop "$stack"
  if [ -n "$made" ]; then
    xcrun simctl shutdown "$made" 2>/dev/null
    xcrun simctl delete "$made"
  fi
}
trap cleanup EXIT

# The stack's fake Apple push service hands every push to this simulator.
"$here/devstack.sh" stop "$stack" 2>/dev/null
rm -rf "$stack"
FLUX_SERVER_BIN=$FLUX_SERVER_BIN FLUX_SIMULATOR=$simulator "$here/devstack.sh" start "$stack" || { echo "failures=1"; exit 1; }

# The simulator plays through the Mac's speakers, so it runs without keyboard clicks or the lock
# sound, the app with -FluxSilent (the UI tests pass it): nothing it plays makes a sound, and the
# fake push service leaves every push's sound out.
xcrun simctl boot "$simulator" 2>/dev/null || true
xcrun simctl spawn "$simulator" defaults write com.apple.preferences.sounds keyboard -bool NO
xcrun simctl spawn "$simulator" defaults write com.apple.preferences.sounds lock-sound -bool NO
# A new simulator's keyboard first shows its slide-to-type introduction over itself, which hides
# a notification's reply field and its Send button: the introduction is taken as seen.
xcrun simctl spawn "$simulator" defaults write com.apple.Preferences DidShowContinuousPathIntroduction -bool YES
xcrun simctl spawn "$simulator" defaults write com.apple.Preferences KeyboardContinuousPathEnabled -bool NO

echo "== Argon2 is upstream's reference code, byte for byte"
if ! "$here/vendor-argon2.sh" >"$build/argon2.out" 2>&1; then
  tail -5 "$build/argon2.out"
  failures=$((failures + 1))
else
  tail -1 "$build/argon2.out"
fi

echo "== FluxKit"
# The desktop's node_modules: the DM vectors' test has the desktop's own code open what the phone sealed.
FLUX_TEST_SERVER=http://127.0.0.1:5250 FLUX_NODE_MODULES=${FLUX_NODE_MODULES:-$ios/../node_modules} \
  swift test --package-path "$ios/FluxKit" --scratch-path "$build/spm" >"$build/fluxkit.log" 2>&1
if grep -q "Test run with .* passed" "$build/fluxkit.log"; then
  grep "Test run with" "$build/fluxkit.log"
else
  grep -E "✘|error" "$build/fluxkit.log" | head -20
  failures=$((failures + $(grep -c "✘ Test .* failed" "$build/fluxkit.log") ))
  [ "$failures" -eq 0 ] && failures=1
fi

echo "== The extension and the app, in a simulator"
rm -rf "$build/ui.xcresult"
TEST_RUNNER_FLUX_TEST_SERVER=http://127.0.0.1:5250 xcodebuild -project "$ios/Flux.xcodeproj" -scheme Flux \
  -destination "id=$simulator" -derivedDataPath "$build/DerivedData" -resultBundlePath "$build/ui.xcresult" \
  COMPILER_INDEX_STORE_ENABLE=NO test >"$build/ui.log" 2>&1
passed=$(grep -c "^Test Case .* passed" "$build/ui.log")
failed=$(grep -c "^Test Case .* failed" "$build/ui.log")
echo "$passed passed, $failed failed"
if grep -q "TEST SUCCEEDED" "$build/ui.log" && [ "$passed" -gt 0 ] && [ "$failed" -eq 0 ]; then
  :
else
  # A failure, or a run that never got to its tests, counts at least once.
  [ "$failed" -gt 0 ] || failed=1
  failures=$((failures + failed))
  grep -E "error: -\[|error:" "$build/ui.log" | head -10
fi

echo "== The extension can't reach the DM keys' own Keychain group"
# The app's whole DM record is in its own group (Shared/DMKeychain.swift); the notification
# extension, which runs on any push, is entitled to the shared one only. Checked in the
# entitlements as written and as this build signed them in.
groups_ok=1
for f in "$ios"/Flux/Flux*.entitlements; do
  grep -q 'me.athion.flux.keys<' "$f" || { echo "$f lacks the DM keys' group"; groups_ok=0; }
done
for f in "$ios"/FluxNotifications/*.entitlements; do
  if grep -qE 'me\.athion\.flux\.(keys|calls)<' "$f"; then echo "$f reaches an app-only group"; groups_ok=0; fi
done
built="$build/DerivedData/Build/Intermediates.noindex/Flux.build/Debug-iphonesimulator"
ext_groups=$(plutil -extract keychain-access-groups json -o - "$built/FluxNotifications.build/FluxNotifications.appex-Simulated.xcent" 2>/dev/null)
app_groups=$(plutil -extract keychain-access-groups json -o - "$built/Flux.build/Flux.app-Simulated.xcent" 2>/dev/null)
case "$app_groups" in *me.athion.flux.keys*) ;; *) echo "the built app lacks the DM keys' group: $app_groups"; groups_ok=0 ;; esac
case "$ext_groups" in *'me.athion.flux"'*) ;; *) echo "the built extension lacks the shared group: $ext_groups"; groups_ok=0 ;; esac
case "$ext_groups" in *flux.keys*|*flux.calls*) echo "the built extension reaches an app-only group: $ext_groups"; groups_ok=0 ;; esac
if [ "$groups_ok" -eq 1 ]; then echo "extension: $ext_groups; app: $app_groups"; else failures=$((failures + 1)); fi

# Calls: the same simulator and build, a stack of their own.
FLUX_SERVER_BIN=$FLUX_SERVER_BIN FLUX_SIMULATOR=$simulator FLUX_IOS_BUILD=$build FLUX_VOICE_NO_GENERATE=1 \
  "$here/voicetest.sh" >"$build/voicetest.out" 2>&1
grep -v "^failures=" "$build/voicetest.out"
voice=$(sed -n 's/^failures=//p' "$build/voicetest.out" | tail -1)
failures=$((failures + ${voice:-1}))

# Streams, music and sounds in a call (roomtest.sh): the same simulator and build, a stack of
# their own.
FLUX_SERVER_BIN=$FLUX_SERVER_BIN FLUX_SIMULATOR=$simulator FLUX_IOS_BUILD=$build FLUX_VOICE_NO_GENERATE=1 \
  "$here/roomtest.sh" >"$build/roomtest.out" 2>&1
grep -v "^failures=" "$build/roomtest.out"
room=$(sed -n 's/^failures=//p' "$build/roomtest.out" | tail -1)
failures=$((failures + ${room:-1}))
# Direct messages: the same simulator and build, a stack of their own with desktop peers.
FLUX_SERVER_BIN=$FLUX_SERVER_BIN FLUX_SIMULATOR=$simulator FLUX_IOS_BUILD=$build FLUX_DM_NO_GENERATE=1 \
  "$here/dmtest.sh" >"$build/dmtest.out" 2>&1
grep -v "^failures=" "$build/dmtest.out"
dm=$(sed -n 's/^failures=//p' "$build/dmtest.out" | tail -1)
failures=$((failures + ${dm:-1}))

echo "failures=$failures"
[ "$failures" -eq 0 ]
