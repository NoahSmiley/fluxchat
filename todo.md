# TODO

## Known issues

- Voice and screen share are not end-to-end encrypted: no code path creates the community group key
  any more, and the client never calls `room.setE2EEEnabled(true)`. See docs/ARCHITECTURE.md.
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
