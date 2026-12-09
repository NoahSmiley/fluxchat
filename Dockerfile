# Builds the Flux server image. The desktop app and web client are not part of it.

FROM rust:1.93-bookworm AS builder
WORKDIR /build

# Build the dependencies against stub sources first, so the layer is reused until the manifests
# change. Cargo loads the whole workspace even to build one package, so every member needs its
# manifest and a stub source; src-tauri gets a stub manifest, as the desktop app's dependencies
# have no place here. A member missing below fails this step, rather than leaving every build to
# compile all the dependencies again.
COPY Cargo.toml Cargo.lock ./
COPY crates/server/Cargo.toml crates/server/
COPY crates/flux-audio/Cargo.toml crates/flux-audio/
COPY crates/flux-voice/Cargo.toml crates/flux-voice/
COPY crates/flux-e2ee/Cargo.toml crates/flux-e2ee/
COPY crates/flux-e2ee-ffi/Cargo.toml crates/flux-e2ee-ffi/
COPY crates/flux-stream/Cargo.toml crates/flux-stream/
# The workspace patches webrtc-sys with its vendored copy (Cargo.toml, [patch.crates-io]), so cargo
# needs that copy to load the workspace, though the server does not link it.
COPY third_party/webrtc-sys/ third_party/webrtc-sys/
COPY third_party/tract-linalg/ third_party/tract-linalg/
RUN mkdir -p src-tauri/src crates/server/src \
    && printf '[package]\nname = "flux-tauri"\nversion = "0.1.0"\nedition = "2021"\n' > src-tauri/Cargo.toml \
    && echo 'fn main() {}' > src-tauri/src/main.rs \
    && echo 'fn main() {}' > crates/server/src/main.rs \
    && for member in flux-audio flux-voice flux-e2ee flux-e2ee-ffi flux-stream; do \
        mkdir -p crates/$member/src && touch crates/$member/src/lib.rs; \
    done \
    && cargo build --release -p flux-server

# Only the server's crate: changes to the desktop app's leave this layer cached.
COPY crates/server/ crates/server/
# The copied sources can be older than the stub build's outputs; make sure cargo rebuilds them.
RUN touch crates/server/src/main.rs \
    && cargo build --release -p flux-server

FROM debian:bookworm-slim

# yt-dlp (a Python zipapp) searches YouTube and fetches its audio for room music, and needs a
# JavaScript runtime for YouTube's challenges (Deno, its default): without one YouTube serves it fewer
# formats, and has served none at all. The server updates yt-dlp daily (`yt-dlp -U`). ffmpeg (Debian's,
# with libopus and soxr) makes the Opus and CD-quality copies of library tracks and measures YouTube
# audio's loudness.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl python3 unzip ffmpeg \
    && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp \
    && curl -fsSL https://github.com/denoland/deno/releases/latest/download/deno-x86_64-unknown-linux-gnu.zip -o /tmp/deno.zip \
    && unzip -q /tmp/deno.zip -d /usr/local/bin \
    && rm /tmp/deno.zip \
    && apt-get purge -y unzip \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=builder /build/target/release/flux-server .

EXPOSE 3001
CMD ["./flux-server"]
