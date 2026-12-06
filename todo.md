# TODO

## Known issues

- Native voice on Windows has run calls and Go Live on one PC (2026-12-04). Not checked there yet:
  the global push-to-talk path into the engine and the audio workers' MMCSS priority.
- Voice RED is off everywhere. The LiveKit Rust SDK (0.12.1) sets codec preferences only for video,
  so the desktop microphone cannot send `audio/red`. Turning it back on needs the SDK to order audio
  codecs, then a check between two desktop apps.
- Native voice: sound the webview plays (screen-share audio, the soundboard, join cues, lobby music)
  is not part of the echo canceller's reference, so on open speakers its echo is not removed.
  Screen-share audio could move into the engine as a subscribe-only screen-room participant.
- Native voice: changing a room's bitrate republishes the microphone (LiveKit has no in-place Opus
  bitrate change), a short gap for listeners.
- A 0.6 computer of an account that has set up its DM recovery key can't read DMs sealed with the
  account key until it updates (its own sends stay readable). Older public keys from before the server
  kept them (December 2026) can be loaded from an old flux.db into `dm_public_keys` if anyone's earlier
  DMs turn out unreadable.
- The webviews have no Content Security Policy (`csp: null`), and message bodies render as HTML: a
  script that got into the page could read the DM key ring. A policy needs to allow the app's own
  scripts and WASM (`'wasm-unsafe-eval'`), inline styles, the server and LiveKit over https/wss,
  images and media from the server and link previews, the Spotify SDK and the YouTube audio proxy.
- DM backups: a computer offline across more than eight backup versions can't check the ones it
  missed, so it keeps its keys and asks for the recovery key; a hash chain over versions would let it.
  A removed computer that also controls the server could, with a version it hides, still feed a
  lagging computer a version under the old backup key (that computer has nothing newer to give away).
- DM key changes from a computer that never was one of the account's (starting over elsewhere) leave
  its old computers ready with the old key, saying they couldn't check it; they need the new recovery key.
- A 0.6 install made after its account set up sends DMs nobody can read (the server no longer records
  its key, which a stolen session could use to forge messages).
- Anyone with an Athion account can sign in and join; there is no invite or allow-list since the
  whitelist routes were removed.

## Features

- Sessions page listing the devices an account is signed in on, with sign-out per device. Per-device
  settings such as soundboard volume could live there instead of in localStorage.
- One voice connection per account: joining a room from a second device disconnects the first.
- Pins for text channels and DMs. Replies exist, as a quote of the message; they could also link to
  the original and jump to it.
- Links to channels and messages: copy one from the context menu, and pasted links render as tags
  that jump to the target.
- Nicknames per community, which members can set for each other.
- Richer profiles: join date, connected accounts, bio.
- Context menus on people in the member list and on message authors (profile, call, nickname, and
  ban for admins). Messages already have one (react, reply, copy, edit, delete), but no "Copy
  message link"; people in voice rooms have one (volume, and Move to for admins).
- Admins can remove reactions.
- DM calls, possibly group DMs as temporary end-to-end encrypted rooms.
- Large files: expiring shares or owner approval above a size limit.
- Uploaded audio files as a source in listening sessions, next to Spotify and YouTube.
- Community events (polls, movie nights, drinking games) and small in-channel polls.
- Recheck notification settings for channels nested in categories, which were reported as not
  inheriting correctly.
