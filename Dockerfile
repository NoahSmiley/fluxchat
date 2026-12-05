# Builds the Flux server image. The desktop app and web client are not part of it.

FROM rust:1.93-bookworm AS builder
WORKDIR /build

# Build the dependencies against stub sources first, so the layer is reused until the manifests
# change. Cargo loads the whole workspace even to build one package, so every member needs its
# manifest and a stub source (flux-voice also its declared example); src-tauri gets a stub manifest,
# as the desktop app's dependencies have no place here. A member missing below fails this step,
# rather than leaving every build to compile all the dependencies again.
COPY Cargo.toml Cargo.lock ./
COPY crates/shared/Cargo.toml crates/shared/
COPY crates/server/Cargo.toml crates/server/
COPY crates/flux-audio/Cargo.toml crates/flux-audio/
COPY crates/flux-voice/Cargo.toml crates/flux-voice/
COPY crates/flux-e2ee/Cargo.toml crates/flux-e2ee/
COPY crates/flux-stream/Cargo.toml crates/flux-stream/
# The workspace patches webrtc-sys with its vendored copy (Cargo.toml, [patch.crates-io]), so cargo
# needs that copy to load the workspace, though the server does not link it.
COPY third_party/webrtc-sys/ third_party/webrtc-sys/
RUN mkdir -p src-tauri/src crates/shared/src crates/server/src crates/flux-voice/examples \
    && printf '[package]\nname = "flux-tauri"\nversion = "0.1.0"\nedition = "2021"\n' > src-tauri/Cargo.toml \
    && echo 'fn main() {}' > src-tauri/src/main.rs \
    && touch crates/shared/src/lib.rs \
    && echo 'fn main() {}' > crates/server/src/main.rs \
    && for member in flux-audio flux-voice flux-e2ee flux-stream; do \
        mkdir -p crates/$member/src && touch crates/$member/src/lib.rs; \
    done \
    && echo 'fn main() {}' > crates/flux-voice/examples/stream_e2e.rs \
    && cargo build --release -p flux-server

# Only the server's crates: changes to the desktop app's leave this layer cached.
COPY crates/shared/ crates/shared/
COPY crates/server/ crates/server/
# The copied sources can be older than the stub build's outputs; make sure cargo rebuilds them.
RUN touch crates/shared/src/lib.rs crates/server/src/main.rs \
    && cargo build --release -p flux-server

FROM debian:bookworm-slim

# yt-dlp (a Python zipapp) resolves YouTube audio streams for listening sessions.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl python3 \
    && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=builder /build/target/release/flux-server .

EXPOSE 3001
CMD ["./flux-server"]
