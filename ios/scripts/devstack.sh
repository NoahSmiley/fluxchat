#!/bin/sh
# A private Flux server for the iPhone app's simulator runs and end-to-end tests: flux-server on
# 127.0.0.1:5250 with its own database, signing in through the fake Athion on 5251 and pushing
# through the fake Apple push service on 5252, which hands each push to the simulator in
# FLUX_SIMULATOR (if set). Nothing here reaches the real athion.me, Apple or the production server.
#
#   FLUX_SERVER_BIN=/path/to/flux-server [FLUX_SIMULATOR=<udid>] ios/scripts/devstack.sh start [dir]
#   ios/scripts/devstack.sh stop [dir]
#
# The pushes the fake service took are in <dir>/pushes.jsonl, one JSON object a line.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
dir=${2:-${FLUX_IOS_STACK:-${TMPDIR:-/tmp}/flux-ios-stack}}

case "${1:-start}" in
start)
  : "${FLUX_SERVER_BIN:?set FLUX_SERVER_BIN to a built flux-server}"
  # Another run's stack (a second checkout's selftest) would answer in this one's place and then
  # vanish under it: refuse to start beside one.
  for port in 5250 5251 5252; do
    if lsof -nP -iTCP:$port -sTCP:LISTEN >/dev/null 2>&1; then
      echo "127.0.0.1:$port is in use: another dev stack (another selftest?) is running" >&2
      exit 1
    fi
  done
  mkdir -p "$dir/uploads"
  PORT=5251 node "$here/fake-athion.mjs" >"$dir/athion.log" 2>&1 &
  echo $! >"$dir/athion.pid"
  # A team key of the stack's own, as Apple issues one (PKCS#8 P-256): the server signs provider
  # tokens with it, and the fake service checks them with its public half.
  openssl ecparam -name prime256v1 -genkey -noout 2>/dev/null | openssl pkcs8 -topk8 -nocrypt -out "$dir/apns.p8"
  openssl ec -in "$dir/apns.p8" -pubout -out "$dir/apns.pub" 2>/dev/null
  : >"$dir/pushes.jsonl"
  PORT=5252 APNS_PUBLIC_KEY="$dir/apns.pub" APNS_KEY_ID=FAKEKEY123 APNS_TEAM_ID=8656625Z2P \
    PUSH_LOG="$dir/pushes.jsonl" FLUX_SIMULATOR=${FLUX_SIMULATOR:-} \
    node "$here/fake-apns.mjs" >"$dir/apns.log" 2>&1 &
  echo $! >"$dir/apns.pid"
  # A `test-` secret turns on test-signup, which the app's debug sign-in and the seed use. GIFs
  # come from the server's built-in test provider, which reaches nothing outside.
  # An empty room closes 3 seconds after its last person leaves (production waits 2 minutes), so
  # the tests can see one go.
  env HOST=127.0.0.1 PORT=5250 PUBLIC_URL=http://127.0.0.1:5250 \
    DATABASE_PATH="$dir/flux.db" UPLOAD_DIR="$dir/uploads" ROOM_CLEANUP_DELAY_SECS=${ROOM_CLEANUP_DELAY_SECS:-3} \
    BETTER_AUTH_SECRET=test-ios-devstack ATHION_URL=http://127.0.0.1:5251 \
    APNS_KEY_PATH="$dir/apns.p8" APNS_KEY_ID=FAKEKEY123 APNS_TEAM_ID=8656625Z2P \
    APNS_ORIGIN=http://127.0.0.1:5252 GIF_PROVIDER=fake \
    RUST_LOG=${RUST_LOG:-info} "$FLUX_SERVER_BIN" >"$dir/server.log" 2>&1 &
  echo $! >"$dir/server.pid"
  for _ in $(seq 1 50); do
    if curl -fsS http://127.0.0.1:5250/api/auth/get-session >/dev/null 2>&1; then
      echo "flux-server on http://127.0.0.1:5250 (data in $dir)"
      exit 0
    fi
    sleep 0.2
  done
  echo "flux-server didn't start; see $dir/server.log" >&2
  exit 1
  ;;
stop)
  for name in server apns athion; do
    if [ -f "$dir/$name.pid" ]; then
      kill "$(cat "$dir/$name.pid")" 2>/dev/null || true
      rm -f "$dir/$name.pid"
    fi
  done
  ;;
*)
  echo "usage: devstack.sh start|stop [dir]" >&2
  exit 2
  ;;
esac
