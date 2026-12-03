# TODO

## Known issues

- Voice and screen share are not end-to-end encrypted: no code path creates the community group key
  any more, the client never calls `room.setE2EEEnabled(true)`, and the native voice engine has only
  the seam for it (`room_options()` in crates/flux-voice). See docs/ARCHITECTURE.md.
- Native voice: only macOS has been run. Windows (WASAPI, MMCSS for the audio workers, the global
  push-to-talk path into the engine) and Linux (`SCHED_FIFO`, the APM shim and libwebrtc link) are
  untested.
- Native voice: remote audio is pulled on libwebrtc's own 10 ms timer (the LiveKit SDK's synthetic
  audio device), not on the output device's clock, so the playout keeps a small buffer per source
  and corrects the drift; pulling NetEq from the device would need a patched webrtc-sys.
- Native voice: Opus in-band FEC is negotiated but only turns on once the SFU reports loss. The
  libwebrtc that webrtc-sys 0.3.55 ships has no `WebRTC-Audio-OpusMinPacketLossRate` field trial and
  no hook into its Opus encoder, so FEC from the first packet would also need a patched webrtc-sys.
- Voice RED is off everywhere. The LiveKit Rust SDK (0.12.1) sets codec preferences only for video,
  so the desktop microphone cannot send `audio/red`. Turning it back on needs the SDK to order audio
  codecs, then a check of every direction: desktop, browser and iOS, each to the others
  (`crates/flux-voice/interop` covers desktop to browser).
- Native voice: sound the webview plays (screen-share audio, the soundboard, join cues, lobby music)
  is not part of the echo canceller's reference, so on open speakers its echo is not removed.
  Screen-share audio could move into the engine as a subscribe-only screen-room participant.
- Native voice: changing a room's bitrate republishes the microphone (LiveKit has no in-place Opus
  bitrate change), a short gap for listeners; adaptive bitrate applies to browsers only.
- Release builds reach the server over plain `http://` and `ws://`; it needs TLS.
- DM keys are per install and the server keeps one public key per user, so a new device or cleared
  storage makes DM history unreadable for both sides. Needs per-device keys or key backup.
- Anyone with an Athion account can sign in and join; there is no invite or allow-list since the
  whitelist routes were removed.
- The iOS app still signs in with the removed email/password endpoints instead of SSO.

## Features

- Sessions page listing the devices an account is signed in on, with sign-out per device. Per-device
  settings such as soundboard volume could live there instead of in localStorage.
- One voice connection per account: joining a room from a second device disconnects the first.
- Message replies, and pins for text channels and DMs.
- Links to channels and messages: copy one from the context menu, and pasted links render as tags
  that jump to the target.
- Nicknames per community, which members can set for each other.
- Richer profiles: join date, connected accounts, bio.
- Context menus: on users (profile, call, nickname, and ban for admins) and on messages (reactions,
  reply, copy link).
- Admins can remove reactions.
- DM calls, possibly group DMs as temporary end-to-end encrypted rooms.
- Large files: expiring shares or owner approval above a size limit.
- Uploaded audio files as a source in listening sessions, next to Spotify and YouTube.
- Community events (polls, movie nights, drinking games) and small in-channel polls.
- Recheck notification settings for channels nested in categories, which were reported as not
  inheriting correctly.
