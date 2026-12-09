#!/bin/sh
# Puts the app on a phone over the network (devicectl), in Release so it talks to flux.athion.me.
# Run ios/scripts/selftest.sh first: it must print failures=0.
#
#   ios/scripts/install.sh [device]         a device's name or id from `xcrun devicectl list devices`;
#                                           the first iPhone available without one
#
# Until me.athion.flux and me.athion.flux.notifications are registered with their capabilities,
# the build is signed with the team's wildcard profile, which can't carry push, the App Group or
# sender pictures (FLUX_ENTITLEMENTS=-wildcard): it gets no pushes. Once they are, run it with
# FLUX_SIGNING=registered.
#
# FLUX_IOS_BUILD   where the build goes (default ios/build)
set -eu

here=$(cd "$(dirname "$0")" && pwd)
ios=$(cd "$here/.." && pwd)
build=${FLUX_IOS_BUILD:-$ios/build}
device=${1:-}
if [ -z "$device" ]; then
  # The identifier of the first iPhone whose state is "available" ("unavailable" isn't).
  device=$(xcrun devicectl list devices 2>/dev/null | grep 'iPhone' | grep -E '[[:space:]]available' |
    grep -oE '[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}' | head -1)
fi
if [ -z "$device" ]; then
  echo "No iPhone is available: unlock it, join the same network, turn any VPN off." >&2
  echo "A phone listed as unavailable is often a stale pairing: restart the CoreDevice daemons." >&2
  exit 1
fi

set -- -project "$ios/Flux.xcodeproj" -scheme Flux -configuration Release -destination generic/platform=iOS \
  -derivedDataPath "$build/DeviceDerivedData" COMPILER_INDEX_STORE_ENABLE=NO
if [ "${FLUX_SIGNING:-wildcard}" = wildcard ]; then
  set -- "$@" FLUX_ENTITLEMENTS=-wildcard
else
  # The identifiers exist: Xcode's account may make their development profiles.
  set -- "$@" -allowProvisioningUpdates
fi

"$here/build-e2ee.sh" || exit 1
mkdir -p "$build"
(cd "$ios" && xcodegen generate --quiet)
xcodebuild "$@" build >"$build/install.log" 2>&1 || {
  grep -E "error:" "$build/install.log" | head -20
  exit 1
}
xcrun devicectl device install app --device "$device" "$build/DeviceDerivedData/Build/Products/Release-iphoneos/Flux.app"
