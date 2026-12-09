#!/bin/sh
# Checks FluxKit's copy of Argon2 (ios/FluxKit/Sources/CArgon2) against upstream: the reference
# implementation, P-H-C/phc-winner-argon2 at tag 20190702 (the one RFC 9106 cites), downloaded
# into a temporary folder and refused unless its SHA-256 is the pinned one. Every vendored file must
# be upstream's byte for byte, and nothing else may be in the folder but the README.
#
#   ios/scripts/vendor-argon2.sh          compares, and fails on any difference
#   ios/scripts/vendor-argon2.sh --copy   writes upstream's files over the vendored ones, then compares
#
# Only what Argon2id needs is vendored: the portable ref.c (not opt.c, which needs SSE), BLAKE2b,
# the encoding and the thread shim, which ARGON2_NO_THREADS (Package.swift) leaves empty.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
dest="$root/ios/FluxKit/Sources/CArgon2"

tag=20190702
url="https://github.com/P-H-C/phc-winner-argon2/archive/refs/tags/$tag.tar.gz"
sha256=daf972a89577f8772602bf2eb38b6a3dd3d922bf5724d45e7f9589b5e830442c

# Upstream path, then the vendored one (relative to $dest).
files="
LICENSE LICENSE
include/argon2.h include/argon2.h
src/argon2.c src/argon2.c
src/core.c src/core.c
src/core.h src/core.h
src/encoding.c src/encoding.c
src/encoding.h src/encoding.h
src/ref.c src/ref.c
src/thread.c src/thread.c
src/thread.h src/thread.h
src/blake2/blake2b.c src/blake2/blake2b.c
src/blake2/blake2.h src/blake2/blake2.h
src/blake2/blake2-impl.h src/blake2/blake2-impl.h
src/blake2/blamka-round-ref.h src/blake2/blamka-round-ref.h
"

copy=false
case "${1:-}" in
  --copy) copy=true ;;
  "") ;;
  *) echo "usage: $0 [--copy]" >&2; exit 2 ;;
esac

work=$(mktemp -d "${TMPDIR:-/tmp}/vendor-argon2.XXXXXX")
trap 'rm -rf "$work"' EXIT

# A tarball fetched before is used again (selftest.sh runs this each time), but only with the
# pinned SHA-256, checked here each time, as a downloaded one is.
cache=${FLUX_ARGON2_CACHE:-$HOME/Library/Caches/flux}
cached="$cache/phc-winner-argon2-$tag.tar.gz"
if [ -f "$cached" ]; then
  cp "$cached" "$work/argon2.tar.gz"
else
  curl -fsSL -o "$work/argon2.tar.gz" "$url"
fi
got=$(shasum -a 256 "$work/argon2.tar.gz" | cut -d' ' -f1)
if [ "$got" != "$sha256" ]; then
  echo "The tarball's SHA-256 is $got, not the pinned $sha256: not using it." >&2
  [ -f "$cached" ] && rm -f "$cached"
  exit 1
fi
if [ ! -f "$cached" ]; then
  mkdir -p "$cache" && cp "$work/argon2.tar.gz" "$cached"
fi
mkdir "$work/src"
tar -xzf "$work/argon2.tar.gz" -C "$work/src"
upstream="$work/src/phc-winner-argon2-$tag"

if $copy; then
  echo "$files" | while read -r from to; do
    [ -n "$from" ] || continue
    mkdir -p "$(dirname "$dest/$to")"
    cp "$upstream/$from" "$dest/$to"
  done
fi

status=0
echo "$files" | while read -r from to; do
  [ -n "$from" ] || continue
  if ! cmp -s "$upstream/$from" "$dest/$to"; then
    echo "differs from upstream: $to" >&2
    diff -u "$upstream/$from" "$dest/$to" >&2 || true
    echo x >> "$work/failed"
  fi
done

# Nothing vendored that isn't upstream's, but the README that names where it came from.
(echo "$files" | awk 'NF { print $2 }'; echo README.md) | sort > "$work/expected"
(cd "$dest" && find . -type f | sed 's|^\./||' | sort) > "$work/actual"
if ! cmp -s "$work/expected" "$work/actual"; then
  echo "The vendored folder's files aren't the list here (- listed, + found):" >&2
  diff -u "$work/expected" "$work/actual" >&2 || true
  status=1
fi

if [ -f "$work/failed" ]; then status=1; fi
if [ "$status" -eq 0 ]; then
  echo "ios/FluxKit/Sources/CArgon2 is phc-winner-argon2 $tag (sha256 $sha256), file for file."
fi
exit "$status"
