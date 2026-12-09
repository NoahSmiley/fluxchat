#!/bin/sh
# A TestFlight build: the app archived in Release (it talks to flux.athion.me), exported for App
# Store Connect and uploaded with altool and the team's App Store Connect API key, as Volumes is.
#
#   ios/scripts/testflight.sh --check              everything short of Apple: an unsigned Release
#                                                  archive, checked for what an upload needs
#   ios/scripts/testflight.sh --registered [--build N]
#                                                  archive, export and upload; only once
#                                                  me.athion.flux and me.athion.flux.notifications
#                                                  are registered with their capabilities and the
#                                                  App Store Connect record exists
#
# Every upload needs a build number of its own: CURRENT_PROJECT_VERSION in project.yml (raise it
# and commit), or --build N for one run. TestFlight build N is 0.1.0 (N).
#
# FLUX_IOS_BUILD   where the archive and export go (default ios/build); both are deleted after
set -eu

here=$(cd "$(dirname "$0")" && pwd)
ios=$(cd "$here/.." && pwd)
build=${FLUX_IOS_BUILD:-$ios/build}
mode=""
number=""
while [ $# -gt 0 ]; do
  case "$1" in
  --check) mode=check ;;
  --registered) mode=upload ;;
  --build) number=$2; shift ;;
  *) echo "usage: testflight.sh --check | --registered [--build N]" >&2; exit 2 ;;
  esac
  shift
done
if [ -z "$mode" ]; then
  # Signing with Xcode's account may register identifiers it can't find: only on purpose.
  echo "usage: testflight.sh --check | --registered [--build N]" >&2
  echo "Upload only once me.athion.flux and me.athion.flux.notifications are registered (docs/ARCHITECTURE.md, \"TestFlight\")." >&2
  exit 2
fi

mkdir -p "$build"
archive="$build/Flux.xcarchive"
export_dir="$build/export"
rm -rf "$archive" "$export_dir"
"$here/build-e2ee.sh" || exit 1
(cd "$ios" && xcodegen generate --quiet)

set -- -project "$ios/Flux.xcodeproj" -scheme Flux -configuration Release -destination generic/platform=iOS \
  -derivedDataPath "$build/ReleaseDerivedData" -archivePath "$archive" COMPILER_INDEX_STORE_ENABLE=NO
if [ -n "$number" ]; then set -- "$@" CURRENT_PROJECT_VERSION="$number"; fi

if [ "$mode" = check ]; then
  echo "== An unsigned Release archive"
  xcodebuild "$@" CODE_SIGNING_ALLOWED=NO archive >"$build/archive.log" 2>&1 || {
    grep -E "error:" "$build/archive.log" | head -20
    echo "The archive failed; see $build/archive.log"
    exit 1
  }
  app="$archive/Products/Applications/Flux.app"
  extension="$app/PlugIns/FluxNotifications.appex"
  problems=0
  say() { printf '%-34s %s\n' "$1" "$2"; }
  fail() { say "$1" "NO: $2"; problems=$((problems + 1)); }
  read_key() { /usr/libexec/PlistBuddy -c "Print :$2" "$1/Info.plist" 2>/dev/null || true; }

  version=$(read_key "$app" CFBundleShortVersionString)
  build_number=$(read_key "$app" CFBundleVersion)
  say "Version" "$version ($build_number)"
  [ "$(read_key "$extension" CFBundleShortVersionString) $(read_key "$extension" CFBundleVersion)" = "$version $build_number" ] \
    && say "Extension's version" "the same" || fail "Extension's version" "differs from the app's"
  [ -d "$extension" ] && say "Notification extension" "embedded" || fail "Notification extension" "missing"
  server=$(read_key "$app" FluxServerURL)
  [ "$server" = "https://flux.athion.me" ] && say "Server" "$server" || fail "Server" "$server"
  [ "$(read_key "$app" CFBundleIcons:CFBundlePrimaryIcon:CFBundleIconName)" = AppIcon ] \
    && say "App icon" "AppIcon (1024, no alpha)" || fail "App icon" "not compiled in"
  [ -n "$(read_key "$app" UILaunchScreen)" ] && say "Launch screen" "LaunchBackground" || fail "Launch screen" "missing"
  read_key "$app" UIBackgroundModes | grep -q remote-notification \
    && say "Background modes" "remote-notification" || fail "Background modes" "no remote-notification"
  read_key "$app" UIBackgroundModes | grep -q audio \
    && say "Background audio (calls)" "audio" || fail "Background audio (calls)" "no audio"
  read_key "$app" NSUserActivityTypes | grep -q INSendMessageIntent \
    && say "Communication notifications" "INSendMessageIntent" || fail "Communication notifications" "no NSUserActivityTypes"
  for key in NSCameraUsageDescription NSPhotoLibraryAddUsageDescription NSMicrophoneUsageDescription; do
    [ -n "$(read_key "$app" $key)" ] && say "$key" "set" || fail "$key" "missing"
  done
  for bundle in "$app" "$extension"; do
    [ -f "$bundle/PrivacyInfo.xcprivacy" ] && plutil -lint -s "$bundle/PrivacyInfo.xcprivacy" \
      && say "Privacy manifest" "$(basename "$bundle")" || fail "Privacy manifest" "$(basename "$bundle")"
  done
  if strings "$app/Flux" | grep -qE "FluxDevToken|FluxCallProbe"; then fail "Debug-only code" "in the release binary"; else say "Debug-only code" "left out"; fi
  compliance=$(read_key "$app" ITSAppUsesNonExemptEncryption)
  say "Export compliance" "${compliance:-not set: App Store Connect asks on each upload}"
  for target in Flux FluxNotifications; do
    plutil -p "$ios/$target/$target.entitlements" | tr -d '\n' | sed 's/  */ /g' | sed "s/^/$target entitlements: /"
    echo
  done
  rm -rf "$archive" "$build/ReleaseDerivedData"
  echo "problems=$problems"
  [ "$problems" -eq 0 ]
  exit
fi

echo "== Archive (Release, signed by Xcode's account)"
xcodebuild "$@" -allowProvisioningUpdates archive >"$build/archive.log" 2>&1 || {
  grep -E "error:" "$build/archive.log" | head -20
  exit 1
}
echo "== Export for App Store Connect"
xcodebuild -exportArchive -archivePath "$archive" -exportPath "$export_dir" \
  -exportOptionsPlist "$here/ExportOptions.plist" -allowProvisioningUpdates >"$build/export.log" 2>&1 || {
  grep -E "error:" "$build/export.log" | head -20
  exit 1
}
echo "== Upload"
# The key's file is ~/.appstoreconnect/private_keys/AuthKey_QH65JF3WYG.p8 (Admin access).
xcrun altool --upload-app -f "$export_dir/Flux.ipa" -t ios --apiKey QH65JF3WYG \
  --apiIssuer 881369cb-ebfe-4005-8e2d-93b9c0ecd785
rm -rf "$archive" "$export_dir" "$build/ReleaseDerivedData"
echo "Uploaded. It shows in App Store Connect's TestFlight tab once Apple has processed it."
