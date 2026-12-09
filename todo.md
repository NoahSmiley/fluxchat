# TODO

## Known issues

- Native voice on Windows has run calls and Go Live on one PC (2026-12-04). Not checked there yet:
  the audio workers' MMCSS priority. The push-to-talk hook (`src-tauri/src/global_keys.rs`, Windows
  only) was rebuilt after it did nothing on a friend's PC (callback only records, scan codes, the
  key's state read every 10 ms, the window's own key events beside it); the Windows build job feeds it
  real input with SendInput, but a person holding a key on a real PC, in a game and with an elevated
  window in front, hasn't tried it yet. "Copy diagnostics" (Voice & Audio, Push to talk) says what
  the hook heard if it still does nothing somewhere.
- Server mute and deafen (`crates/server/src/voice_moderation.rs`) are tested against a stand-in for
  LiveKit's API, and the engine's side (publishing again once allowed, subscribing again once
  undeafened, `crates/flux-voice/src/client.rs`, `on_server_permission`) only in unit tests: try a
  mute, a deafen and lifting each in a real call between two desktop apps before a release.
- Push-to-talk in other apps on macOS (`src-tauri/src/global_keys_mac.rs`) is unit-tested and
  compiled, but the tap itself has not run with Input Monitoring granted: try it on a Mac before a
  release.
- DPDFNet-2 runs while muted and deafened, about nine tenths of a call's CPU (332 ms of CPU a second
  against 50 without it). Pausing it then would need a start without the quiet first moments a cold
  model has (`docs/ARCHITECTURE.md`, "Starts and switches").
- The native voice engine's reports (`voice-event`: participants, speaking, the call's connection,
  frame decryption, stats, devices, the stream's state) still arrive as app events, which any page or
  frame allowed to emit events can fake (the pop-outs). None
  reaches the microphone, which push-to-talk's own channel now guards, but a fake one can make the
  app leave a call, show who is speaking wrongly, or show a participant whose frames it can't decrypt
  as readable. Sending them over a channel the page hands the engine, as push-to-talk does, would
  close it.
- Voice RED is off everywhere. The LiveKit Rust SDK (0.12.1) sets codec preferences only for video,
  so the desktop microphone cannot send `audio/red`. Turning it back on needs the SDK to order audio
  codecs, then a check between two desktop apps.
- Native voice: sound the webview plays (screen-share audio, room music, the soundboard, join cues,
  lobby music) is not part of the echo canceller's reference, so on open speakers its echo is not
  removed, and it plays on the system's default output rather than the device chosen for voice.
  Screen-share audio could move into the engine as a subscribe-only screen-room participant, and room
  music as a source the playout thread mixes (it would also start exactly on time).
- Room music hands over from one track to the next with two `<audio>` elements, within tens of
  milliseconds: near gapless, not sample-exact. A gapless album (a live set, a classical work) needs a
  player that decodes and schedules the audio itself (Web Audio, or one MediaSource fed track after
  track).
- Room music in the macOS app needs WebKit from Safari 18.4 (macOS 15.4) for Ogg Opus; an older
  WebKit gets lossless whatever the upload. A WebM copy would reach back to Safari 17.4.
- Native voice: changing a room's bitrate republishes the microphone (LiveKit has no in-place Opus
  bitrate change), a short gap for listeners.
- A 0.6 computer of an account that has set up its DM recovery key can't read DMs sealed with the
  account key until it updates (its own sends stay readable). Older public keys from before the server
  kept them (December 2026) can be loaded from an old flux.db into `dm_public_keys` if anyone's earlier
  DMs turn out unreadable.
- The Content Security Policy allows `'unsafe-inline'` styles (React's `style` attributes); moving
  them to classes would let it drop that.
- Release builds have no web inspector; a diagnostic build is `npm run tauri build -- --features
  devtools`.
- DM backups: a computer offline across more than eight backup versions can't check the ones it
  missed, so it keeps its keys and asks for the recovery key; a hash chain over versions would let it.
  Meanwhile it sends nothing: the server names a newer account key than its own. A removed computer
  that also controls the server can do worse to a computer that was offline since before the removal:
  hide every version after it and name the old account key as the current one. That computer can't
  tell it missed anything, and goes on sealing what it sends with the old account key, which the
  removed computer holds and so reads, until it sees a newer version; its contacts open those
  messages as from an earlier key of the person's. A hash chain doesn't help there (nothing newer is
  shown). Contacts refusing messages sealed with a key of the person's they know was replaced (they
  were told of the new one) would.
- DM key changes from a computer that never was one of the account's (starting over elsewhere) leave
  its old computers ready with the old key, saying they couldn't check it; they need the new recovery key.
- DM contacts: a computer about to be removed can neither change the key accepted for someone on
  the others nor add keys that count for them there (each computer counts only the keys it took
  itself). Entries are signed by the computer whose view they are, taken only from a computer the
  account knows and didn't remove, and, if they change what a computer keeps, only for a key the
  server lists for that person; a removed computer's are dropped. What stays: until it is removed, a
  stolen computer can write in its own name a key the server does list for someone (an older one of
  theirs, which a computer they removed may hold), and a computer taking its first look at the
  account then takes it. Comparing codes shows it; the removal ends it.
- DM contacts: after Flux's server is restored from a backup taken before one of the account's key
  changes (a removal, a start over, a rotation), a contact's computer that never saw the newer key
  (offline through the change, or set up after it) is shown that the account's key changed, to the
  one the server went back to, and offered to accept it. One who accepts without comparing codes
  seals to a key a computer removed after the backup may hold, until a computer of the account puts
  its version back. Comparing codes shows it (the account's computers have moved on). A computer
  that saw the account move on from that key (accepted it before, was shown it and passed it by, or
  saw it listed when it accepted a newer one) never offers it again (review 9, `movedOn`); the
  simulator no longer excuses any of this.
- DM contacts: until it is removed, a stolen computer can write someone's entry over with a key of
  its own dated a few minutes ahead. The account's computers don't take it, and keep their own view,
  but an entry dated ahead isn't written over (it looks like another computer's newer acceptance),
  so no version holds the keys of that person's a computer sealed to since. Reinstalled then, while
  the server hides that person's real key (or after the person here accepted the server's key on
  another computer), that computer can't read what it sent them. The simulator finds it at scale;
  `scenarios-review6.test.ts` keeps it as an expected failure ("a known issue"), which turns red
  once it is fixed. Writing the keys a computer sealed to into the served entry, without taking
  that entry's key, would close it.
- DMs to and from people who aren't set up stay v1: the server could pass one off as the other
  person's or show it twice. Every DM still carries the time the server says it was sent.
- DM keys after a restore: Put mine back removes again only the first computer whose removal the
  server lost (an approval names one computer). Any other such computer stays out: the version
  seals nothing for it, it isn't in the ring, and its DMs and key shares are dropped (not a sealed
  computer). But the server no longer refuses its id, a session of it from before the restore works
  again, and, until a computer puts its version back, it holds the backup key of the restored
  version, so it can write to the backup in that window. An approval naming several computers would
  close it. A computer whose account key a removed computer holds (a version sealed for it after a
  restore lost its removal) can't remove it again on a server restored to before the account set
  up (a first version takes only a setup approval), and won't put that key back: another computer's
  Put mine back comes first, then Remove it again.
- DMs: a message sealed with a conversation key someone re-shared (earlier messages, after a key
  change) isn't checked against when this account's keys were replaced: a re-shared key doesn't say
  which of this account's keys it pairs with. So a removed computer that kept such a key can, with
  the server's help, show the account a message as that person's, sealed with it and dated after
  the removal. Keeping, with each re-shared key, the key of this account's it pairs with would let
  the app date them.
- DMs and notes to yourself: until it is removed, a stolen computer can write into the ring a key
  pair of its own that is never the account's current key (merging takes any sound pair). The
  computers that were in the account then never mark it replaced (a computer joining later marks it
  replaced as of the version it joins from), so after the removal, with the server's help, it can
  show them a note, or a message as the account's own in any DM, sealed with that key and dated after
  the removal. Marking a key replaced, on each computer, as of the version in which it first entered
  that computer's ring without being its current key (as a join already does for the version it
  joins from) would close it; it changes how replaced keys are kept, so it waits for review.
- DMs: a message a contact's computer sealed to this account's old key around a removal (before it
  heard of the new key; the server dates it after the removal) is hidden on this account's computers
  for good, as sealed with a replaced key: the contact sends it again. An up-to-date app fetches the
  new key on the key change event before it sends, so this needs that event to arrive late.
- DMs: a removed computer that also controls the server can still send the account's contacts
  messages sealed with the account key of before the removal (an honest server drops them: the
  session isn't a sealed computer's). The account's own computers don't show them (sealed with a key
  replaced before they were sent, by the server's date); its contacts show them as the person's, from
  an earlier key. Contacts could refuse messages sealed with a key of the person's they were told was
  replaced, by when they were told rather than by the server's date.
- Sign-in: Flux's server lets each address start 10 sign-ins a minute, and Athion lets Flux's server
  start 300; a flood from 30 addresses or more can still use those up for a minute at a time. Key
  change approvals are counted apart at Athion (120 a minute) and per user here, so a removal still
  gets its approval.
- Once an account set up, the DMs its 0.6 apps send reach nobody: the server drops a set-up account's
  DMs from any session that isn't one of its sealed computers, and 0.6 never says which computer it
  is (which a removed computer's fresh sign-in could otherwise use to send as the account). The 0.6
  app still shows them as sent, and its user isn't told. Everyone is to update.
- Anyone with an Athion account can sign in and join; there is no invite or allow-list since the
  whitelist routes were removed. Someone who left or was removed can't come back at all, since
  sign-in never re-adds an existing account.
- Server-wide gateway events (presence, who is in which room, channel and room names, member and
  role changes) go to every signed-in connection, so someone who left or was removed still gets
  them. They should go to the server's members only. Channel messages already stop.
- Messages from someone who left or was removed show the start of their id instead of a name: the
  app names authors from the member list, which has only current members.
- Someone who left or was removed while their app was closed opens it to the loading spinner, which
  stays: with no server the main view has nothing to show until they open Direct messages. (With
  the app open, they land in Direct messages.)
- Message formatting is drawn by the app, so 0.6 apps show the marks as typed, a spoiler's text in
  the open included (in the list, their notifications and the reply quotes they write; newer apps
  hide a spoiler in such a quote when they show it).
- A deleted sticker's upload stays on disk and at its address, as a deleted custom emoji's does.
- GIFs through KLIPY wait for KLIPY's written approval: its terms forbid a server calling its API and
  streaming its media, as Flux does, unless it approves (docs.klipy.com/integration-requirements).
  The KLIPY client has only met a local server shaped like KLIPY's documented API, never KLIPY.
  Then: a production key with ads left off, and `GIF_PROVIDER=klipy` and `GIF_API_KEY` on the server
  (README, "GIFs").
- A GIF sent in a DM shows its animation to its sender only in the app that sent it, until it
  restarts (it is kept in memory); elsewhere the sender sees the tile, as the other person does.

## Features

- End-to-end encrypted channels as a per-channel setting (owner's call, 2026-12-07: wanted, not urgent;
  after 0.7's DM key system ships, since it builds on the account keys). Channels stay readable by
  the server by default. The design to keep it invisible:
  - a channel key sealed to each member's account key, so every computer and the phone get it the
    way they get DM keys;
  - an admin's app lets each new member in once, so the server can't add a fake member and get the
    key (the hole the March 2026 server key had); new members then get the older keys and see full
    history;
  - removing someone rotates the key;
  - search from a local index each device builds in the background (desktop: full history, phone:
    recent, with older pages searched on demand);
  - link previews and screen-sized photo copies made by the sender;
  - mentions sent as user ids, so push and badges still work;
  - deletions and edits by message id, with a deleted-ids list for devices that were offline;
  - a device missing a key quietly asks other members' apps.
- Message formatting: Mod+B, Mod+I and Mod+U work in the composer only, not while editing a message
  in place (`MessageEditor`).
- Sessions page listing the devices an account is signed in on, with sign-out per device. Per-device
  settings such as soundboard volume could live there instead of in localStorage.
- One voice connection per account: joining a room from a second device disconnects the first.
- Pins in DMs (text channels have them). Both people would pin; the server would keep which message
  and when, never what it says, and the list would be decrypted in the app (`src/stores/dm`).
- Replies exist, as a quote of the message; they could also link to the original and jump to it
  (`jumpToMessage` in `src/stores/chat/jump.ts` does the jumping).
- Links to channels and messages: copy one from the context menu, and pasted links render as tags
  that jump to the target.
- Nicknames per community, which members can set for each other.
- Richer profiles: join date, connected accounts, bio.
- Context menus on people in the member list and on message authors (profile, call, nickname, and
  Remove for admins, which is only in Settings, Members for now). Messages already have one (react, reply, copy, edit, delete), but no "Copy
  message link"; people in voice rooms have one (volume, and Move to for admins).
- Admins can remove reactions.
- DM calls, possibly group DMs as temporary end-to-end encrypted rooms.
- Large files: expiring shares or owner approval above a size limit.
- Uploaded audio files as a source in room music, next to the library and YouTube.
- Community events (movie nights, drinking games). Polls exist in channels (docs/ARCHITECTURE.md,
  "Polls"); DMs have none, since the server can't count what it can't read.
- Recheck notification settings for channels nested in categories, which were reported as not
  inheriting correctly.
- Threads: a search result or a forward from a thread opens the thread beside its channel
  (`jumpToMessage`), but the panel doesn't yet bring the message into view; a thread can't be muted on its own (its channel's mute and
  notification setting cover it); following or unfollowing on one computer reaches the user's
  others when they reconnect; the message a thread started from shows in its panel without its
  reactions. Threads in DMs would have to be end-to-end encrypted like the DMs, and the server
  couldn't name or count them; threads are channels only for now. Reply in thread moves the text
  you wrote, not files waiting to be sent (they stay in the channel's composer). The archived
  threads' search matches ASCII letters in any case and other letters only as typed. The iPhone
  app shows no threads yet.
