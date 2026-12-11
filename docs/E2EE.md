# End-to-end encryption

Calls and direct messages in Flux are end-to-end encrypted: the server, LiveKit and anyone who
gets into the homelab carry them but cannot read, hear or see them. Text channels are not
(docs/ARCHITECTURE.md, "Messages, files and search"). The two use different schemes: a call is an
MLS group that lives as long as the call (the first part below); a conversation's messages stay
readable for good, so each account has a long-lived DM key, backed up under a key its Athion
password opens (the second part, "Direct messages").

# Calls

Every call in Flux is end-to-end encrypted. The server, LiveKit and anyone who gets into the
homelab route the audio and screen share but cannot hear or see them. Only the people in the
call hold the keys, and the keys change whenever someone joins or leaves.

The design follows the shape of Discord's DAVE protocol (an MLS group per call, a key per
sender derived from the group, a code everyone in the call can compare), built from the public
MLS standard (RFC 9420, via the `openmls` crate) and LiveKit's frame encryption. No code comes
from Discord.

## What it protects, and what it doesn't

- Protected: the content of voice and screen share (audio, video, screen audio).
- Not protected: who is in a call, when, for how long, and how much they talk. The server needs
  those to run calls.
- A leaver can't decrypt anything sent after they left. A joiner can't decrypt anything sent
  before they joined.
- The server can't quietly add a listener: it would show up in "Who can hear this call", and
  the call code would differ between the people it split.
- The server can't slip in media of its own, or make a client take a member's frames in clear:
  the desktop and iPhone apps play and show only frames that decrypted under a current key of a current
  member, whatever the server says a track is ("Who is heard", "Screen share in the webview").
- Someone who left can't come back in unseen with an old token: they are neither heard nor
  shown, their keys are destroyed, and the server takes them out of LiveKit's rooms.
- Someone who left can't go on hearing the call, or pass frames off as a member's, for more than
  1.5 s after a client enters the first epoch without them, however the server withholds
  `e2ee_execute` or churns epochs ("The key schedule").
- The server can't hide a listener by adding and removing it faster than any grace ("Hidden
  holders"), make a client someone else in a LiveKit room ("Whose connection it is"), or have a
  frame of its own skip decryption: no client honours server-injected frames or magic-byte
  passthrough ("No frame skips decryption").

Known limits, which these pieces don't cover:

- **Replay.** libwebrtc's frame decryption (and livekit-client's worker) keeps no replay window:
  a frame that decrypted once decrypts again. A server, or anyone on the media path, can send a
  member's earlier frames of the same epoch again, or reorder them, and clients play or show them
  as new. They can't change them or make new ones, and once the epoch's slot is no longer live
  ("The key schedule") its frames don't decrypt any more. The fix is a frame counter checked per
  sender inside the frame cryptor (SFrame's replay window), which neither libwebrtc's nor
  livekit-client's has; it would mean patching both, and iOS's.
- **Who in the group sent a frame.** Every member derives every member's frame secrets (the MLS
  exporter is the group's), so a member could make frames that decrypt as another member's. Frames
  are authenticated as the group's, not the sender's; telling members apart would need a signature
  per frame or per-sender keys only that sender holds.
- **A client the server stops sending commits to** keeps its last epoch and its own key until it
  notices: a later epoch's proposals or e2ee_execute (it resets then), or the call ending. Until
  then whoever left in an epoch it missed can still hear it.

Chat messages are not covered by this part; direct messages have their own scheme ("Direct
messages", below).

## Pieces

| Piece | Where | Job |
| --- | --- | --- |
| Protocol core | `crates/flux-e2ee` (Rust, built native and to WASM) | MLS group per call, frame keys, call code |
| Relay | `crates/server/src/e2ee.rs` | Orders group changes, relays opaque MLS messages. Never sees a key. |
| LiveKit access | `crates/server/src/voice_access.rs` | Short tokens; takes whoever isn't in the call out of its LiveKit rooms |
| Webview viewer | `src/lib/e2ee/worker-patch.ts`, `src/lib/e2ee/verified-frames.ts` | livekit-client's worker patched to decrypt every frame; shows only what decrypted under a current member's key |
| Hidden holders | `src/lib/e2ee/hidden-holders.ts` | Flags key holders the call doesn't show, latched until acknowledged |
| Client | `src/lib/e2ee/` (TS + the WASM build) | Runs the call's MLS member, hands frame keys to LiveKit |
| Native voice | `crates/flux-voice` | Encrypts and decrypts voice frames with the keys it is given |
| iPhone | `crates/flux-e2ee-ffi` (the core behind a C interface), `ios/FluxKit/Sources/FluxCall` (CallE2EE, a port of the client's call.ts), `ios/Flux/Call/VoiceRoom.swift` and `ScreenRoom.swift` (LiveKit's Swift SDK) | The same member and frame keys on the phone; it watches screen shares but never shares |

## Identity

- Each device has an Ed25519 signing key, made on first use and kept on the device (IndexedDB
  in the app's webview; on the iPhone the Keychain, in an access group of the app's own, this
  device only, readable after the first unlock, never synced, one per account). It never leaves
  the device. Like the desktop's, it is kept across sign-outs, so a server that ends a session
  can't make the device a new one to everyone; a reinstall (or cleared data) is a new device.
  Calls need nothing else: not the Athion password, not the DM vault.
- The fingerprints seen per user (below) are the device's, kept across sign-outs, and a notice of
  a new one stays until the person acknowledges it (on the iPhone, across calls and launches, with
  a notification when the app is off screen).
- In the call's MLS group, a member's credential is a BasicCredential whose identity is the
  user id (the same string as their LiveKit identity), signed with that device key.
- The key's fingerprint (first 16 bytes of SHA-256 of the public key, shown as hex in groups)
  identifies the device. The client remembers fingerprints it has seen per user and says so
  when a user turns up with a new one.

## The group

- Ciphersuite: `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` (0x0001).
- One group per voice channel while the call lasts. The first person in creates it; it ends
  when the last person leaves.
- Each join uses a fresh KeyPackage, so a call's keys never depend on a long-lived secret
  (the device key only signs).
- Welcomes carry the ratchet tree (`ratchet_tree` extension), so joiners need nothing else.
- Commits carry their proposals by value. The server is not an MLS member or external sender.
- KeyPackages, commits and Welcomes each travel as one MLSMessage (RFC 9420 section 6);
  commits are PrivateMessages.
- A committer leaves out an add whose KeyPackage is invalid, isn't for the user id it is listed
  under, or would put a user or device key in the group twice. The server can't see which; a
  left-out joiner's Welcome fails and it resets. A commit with no Welcome added nobody.

## Frame keys

After every epoch change, each member derives, for every member `M` (themselves included) and
purpose `P` (`voice` or `screen`):

```
frame_secret(M, P) = MLS-Exporter("flux/e2ee/v1/frame", UTF8(P) || 0x00 || UTF8(M), 32)
```

- These 32 bytes are handed to LiveKit as raw key material for participant identity `M` in the
  voice room (`voice`) or the screen room (`screen`). LiveKit derives the AES-GCM key with its
  default PBKDF2 (salt `LKFrameEncryptionKey`), which matches on Rust and JS.
- Key index = `epoch mod 16` (LiveKit's default key ring of 16). Receivers pick the key by the
  index each frame carries, so old and new keys both work during a change.
- A sender with no key sends nothing that can be heard (LiveKit drops the frame). Calls fail
  closed.
- The iPhone sets the same keys through LiveKit's Swift SDK (`BaseKeyProvider`, per-participant
  keys, raw bytes, PBKDF2 with the default salt, AES-128, a ring of 16, no ratcheting, a failure
  tolerance of 10 with the desktop's once-a-second re-arm). Its own new key goes in, and becomes
  the sender's key index, only at `e2ee_execute`; before its first key the sender's index has no
  key, so libwebrtc drops every frame. The SDK is vendored and patched
  (`third_party/client-sdk-swift/README.md`): an encryptor on its microphone as the sender is made
  (no encryptor, no publish), and a decryptor on every remote track, whatever the server's
  `TrackInfo` says; every remote audio track starts at volume 0, including streams it can't map to
  a participant. No frame skips decryption: the join's trailer for "server-injected frames" is never
  installed and the key provider's "uncrypted magic bytes" are empty, so a server can't put
  cleartext on a member's track (libwebrtc forwards a frame ending with either as it is).
- On top of that the phone holds two gates of its own (`ios/Flux/Call/VoiceRoom.swift`):
  - The microphone's source (before the encoder) is silent unless its current publication is
    marked encrypted, its encryptor has reported in, it went out under the phone's own user id,
    and the phone sends with a key of the group it is in. It is closed when a call starts, and a
    full reconnect closes it until the republished microphone is checked.
  - A remote microphone plays only once a frame of it has decrypted and its sender is in the
    group now; anyone else (marked unencrypted, a former member still sending, a stream nobody
    can map) stays at volume 0 and is let go.
- Screen shares, which the phone only watches (`ios/Flux/Call/ScreenRoom.swift`), follow the same
  rule (`PlaybackPolicy`): each member's `screen` key is installed for `<userId>` and
  `<userId>-stream` and forgotten at every index when they leave; a screen share is subscribed to
  only if the server marks it encrypted and its sender maps to a member of the group, starts
  stopped, and is drawn (its sound turned up) only once a frame of it has decrypted and while its
  sender is in the group. Who is streaming is what decrypted, not the server's list. A share the
  server forces on the phone anyway is stopped and let go, and a track is stopped before it is
  unsubscribed.
- The phone (`CallE2EE.swift`) applies "The key schedule" below as the desktop does. Its key
  sink overwrites only slots it filled, so a gateway reconnect (a fresh call state, joining as a
  newcomer) still drops whoever left meanwhile. It stops sending (its sending key replaced with
  random bytes, the source silent) and drops every key on a reset, when the group fails and when
  it leaves. Who is talking comes from the decrypted audio of the people in the group, not the
  server's list of speakers.
- LiveKit's identity for the phone is the server's word (its token). Under someone else's, the
  phone would encrypt with that person's key, so after connecting and after every reconnect it
  checks LiveKit knows it by its own user id, and leaves the call if not ("Whose connection it
  is").
- A LiveKit disconnect ends the phone's call whatever ended it (the server takes people out of
  LiveKit when they leave, are moved or removed, or drop past the grace); it never reconnects on
  the old token. A way back is a new join: a new token, a new gateway join. LiveKit's Swift SDK
  keeps the token LiveKit refreshes during a call for its own reconnects, as the JS and Rust ones
  do, so a call outlives the 10 minutes of the token it joined with.
- The phone's warnings (`CallSecurityWatch`) follow "Hidden holders" below; its occupants are the
  gateway's. The device keys it has seen are kept per account and server on the device.

## Call code

The MLS epoch authenticator, turned into 30 decimal digits in six groups of five. It is the
same for everyone in the same group at the same epoch. If two people read different codes,
someone is between them. Shown in the call panel; it changes whenever someone joins or leaves.

```
code = for i in 0..6: (u64 from the first 5 bytes of SHA-256(authenticator || i) big-endian) mod 100000, 5 digits zero-padded
```

`i` is a single byte. Groups are joined with single spaces.

## Messages

Sent over the existing gateway WebSocket. `type` is snake_case, fields camelCase, binary
values are standard base64. Only a current voice participant of `channelId` may send these;
anything else is ignored.

Client to server:

| type | fields | when |
| --- | --- | --- |
| `e2ee_key_package` | `channelId, keyPackage` | right after joining a voice channel |
| `e2ee_commit` | `channelId, epoch, commit, welcome?` | answering `e2ee_proposals`; `epoch` is the epoch the commit was made in |
| `e2ee_ready` | `channelId, epoch` | after installing the keys for `epoch` |
| `e2ee_reset` | `channelId, keyPackage` | this client's group state broke; take it out and add it back |

Server to client:

| type | fields | to |
| --- | --- | --- |
| `e2ee_create` | `channelId` | the first person in: create the group (epoch 0) alone |
| `e2ee_proposals` | `channelId, epoch, add: [{userId, keyPackage}], remove: [userId]` | every member at `epoch` |
| `e2ee_commit` | `channelId, epoch, commit` | every member of the old epoch who stays; `epoch` is the new epoch |
| `e2ee_welcome` | `channelId, epoch, welcome` | each member the commit added; `epoch` is the new epoch |
| `e2ee_execute` | `channelId, epoch` | every member of `epoch`: start sending with its key |

## How a change happens

The server keeps, per voice channel: the members (user ids) as of the last accepted commit, the
epoch, the changes waiting (adds with their KeyPackages, removes), and at most one change in
flight. Changes are strictly one at a time.

1. Someone joins: they send `e2ee_key_package`. If the group has no members, the server makes
   them the only member at epoch 0 and sends `e2ee_create`. Otherwise their add waits.
2. Someone leaves (leave, disconnect once its grace is over, moved to another channel, removed by
   an admin, room deleted): their remove waits. A waiting add for someone who left is dropped.
3. When nothing is in flight and something waits, the server sends `e2ee_proposals` with all
   waiting adds and removes to every member (minus anyone being removed).
4. Any member may answer with `e2ee_commit`. The first commit for the current epoch wins; later
   ones are ignored. The server moves to `epoch + 1`, updates the members, and sends the
   winning commit to the staying old members and the welcome to the new ones.
5. A member that sent the winning commit merges its own pending commit (it recognises it by
   bytes). Everyone else drops any pending commit of their own and processes the winner.
6. Everyone at the new epoch installs the other members' new keys at index `epoch mod 16`, then
   sends `e2ee_ready`. Their own new key is installed but not yet used for sending.
7. When every member is ready, or 1.5 s after the commit, the server sends `e2ee_execute`. Each
   member starts sending with its new key. Then the next waiting change, if any, goes out. What a
   member does when `e2ee_execute` is late, withheld, or for an epoch it never entered, and which
   keys it keeps meanwhile: "The key schedule".

If no commit arrives within 3 s, the server sends the proposals again. If every member leaves
mid-change, the group ends; if adds are still waiting, the first waiting joiner gets
`e2ee_create` and the rest are added to the new group.

A client that can't process a commit or welcome sends `e2ee_reset` with a fresh KeyPackage. The
server queues its removal and re-addition as one change. While it is out of the group (resetting,
failed, or rejoining after the gateway reconnected) it sends under no key and hears nobody ("Who is
heard").

What the relay does in the cases above leave open:

- `e2ee_create` needs no `e2ee_ready` and is not followed by `e2ee_execute`: alone in the group, the
  creator sends with its epoch 0 key at once.
- A commit answering proposals that add anyone must carry `welcome`; one without it is ignored.
- Everything goes to the one connection the user joined the voice channel with, never to their other
  windows or devices, and only that connection may send. Joining the same channel from another
  connection takes the first one's place: the user's old leaf is removed, and the new connection
  sends its own KeyPackage to be added.
- Proposals, commits and `e2ee_execute` skip members on their way out or being added back (left,
  reset), and the ready barrier doesn't wait for them.
- An admin's move takes the user out of the group at once, before their app moves.

A dropped connection (a phone changing networks) doesn't leave at once:

- A voice connection that drops, rather than leaving, being moved or having its room deleted,
  keeps the user's seat for 15 seconds (`ws/gateway/voice.rs`, `hold_voice`). Nobody hears of it: the
  participant list doesn't change, no leave is announced, and its leaf stays in the group. It still
  counts as a member (proposals wait for its commit like anyone's, and the ready barrier for its
  `e2ee_ready` until the deadline), and what the relay sends it meanwhile is kept. A connection
  whose session was signed out leaves at once.
- The same user joining the same channel from a new connection within those 15 seconds takes the
  seat over, in its place in line:
  - with `resume: true` on the join (`voice_state_update {action: "join", e2ee: 1, resume: true}`),
    the leaf moves too: the relay's messages go to the new connection, first what was kept for the
    old one, in order, and the new connection speaks for the leaf. Nothing is announced and nothing
    re-keys. The client must still hold the leaf's MLS state; one that doesn't (it missed a
    commit, or isn't the device that was in the call) sends `e2ee_reset`.
  - without it, the old leaf is removed and the new connection sends its KeyPackage, as for any
    takeover, but still with no leave or join announced in between.
- A seat the user's other connection still holds (the server hasn't noticed the old socket is gone)
  is taken over the same way, `resume` moving the leaf; without `resume` that is the takeover
  above, announced as a join as before.
- No rejoin within 15 seconds: the user leaves as they did at once before, announced, and their
  remove waits. Leaving from another connection (`action: "leave"` for that channel), an admin's
  move, a join of another channel by the user, or the room's deletion ends a held seat at once.
- A new connection is told the voice states on connecting, so a client can see its seat is still
  held before it asks to resume. A `resume` with no seat left to take is an ordinary join (announced,
  so the client sees its own `voice_join_leave` join and knows to send a KeyPackage).

## The key schedule

When a client sends with a new key, and which keys it keeps to receive with. The desktop
(`src/lib/e2ee/call.ts`, the reference) and the iPhone (`ios/FluxKit/Sources/FluxCall/CallE2EE.swift`)
apply these rules identically.

Terms:

- **X**: the last epoch this client executed, the one whose own key it sends with. None before
  its first execute, and none while it is out of a group (starting, resetting, failed, disposed).
- **R_X**: who held keys at X, as (user id, device fingerprint) pairs.
- **Held**: the newest epoch entered while its `e2ee_execute` hasn't come. Its own key is ready
  but not sent with.
- **Executing** an epoch E: setting the own key at E's slot and sending with it. E becomes X.
- **A shrink**: entering an epoch whose roster lacks some entry of R_X, as a (user id,
  fingerprint) pair, other than this client's own leaf. A member who left counts, and so does a
  device replaced by another under the same user id: the replaced device still holds X's keys.
  So does another device under our own id that held X.

The execute deadline:

1. It is armed when the first epoch after X is entered: deadline = entered + 5000 ms. Epochs
   entered after it (churn, self-update commits) never restart it or move it later.
2. On a shrink the deadline becomes min(deadline, entered + 1500 ms). It never moves later. The
   first shrink's entry time since X is the shrink time.
3. At the deadline the client executes the newest held epoch, exactly as on `e2ee_execute`. It
   switches rather than stops: every member who stayed installed that epoch's keys on entering
   it, and nobody who left can derive them. So a departed member's key stops being used within
   1.5 s of the shrink, and the call goes on even if the server never executes.
4. `e2ee_execute` for the held epoch executes it and disarms the deadline. One for an older epoch
   than the one held is ignored, and the deadline keeps running. One for an epoch this client
   never entered (it missed a commit) makes it reset.
5. Creating a group (epoch 0, alone) executes epoch 0 at once. A joiner has no X: the deadline is
   armed by the epoch its welcome brings, and there is no shrink to see.
6. The times are 5000 ms (execute deadline), 1500 ms (after a shrink) and 2000 ms (retiring, below):
   `KEY_SCHEDULE` in `call.ts`. Tests may shorten them.

Which keys a receiver keeps ("live" slots, ring index = epoch mod 16):

- On entering epoch E: for each member of E, only the slots of X and E stay. The X executed before
  X, if it was still retiring, goes at once. Every slot of anyone not in E is overwritten.
- After executing E, by the event or the deadline, the X before stays live until it retires, then
  goes. It retires at executed_at + 2000 ms, or at shrink time + 1500 ms if a shrink happened since
  that X, whichever is earlier. The X before is the key a departed member holds, and no honest member
  sends under it past its own shrink deadline. Until it retires the live slots are that X and E.
  After, only E, and a newer held epoch's if one is entered.
- So at most two slots per member are live: two while a change goes round, one at rest.
- Overwriting writes random bytes into the slot (LiveKit can't forget a key). It covers the slots
  actually installed, `retain(live epochs, members)` on both clients, which also covers a fresh
  call state after a gateway reconnect. A frame is played or shown only if it decrypted under a
  live slot: libwebrtc and livekit-client find random bytes in any other.
- Own keys: the voice sender is always on X, which is live. The native stream keeps only the slot
  it sends with: switching or dropping its key overwrites every other.

Under churn of 16 epochs or more within one deadline, X and the newest epoch share a slot. The
newer key replaces X's, and members don't hear one another until the deadline, 5 s at most. That
is a matter of availability only.

## Joining a call

A voice join must say the client speaks this protocol (`e2ee: 1` on the join message). The
server refuses a join without it ("Calls are end-to-end encrypted. Update Flux to join."). Until
a client has its first keys, it can neither hear nor be heard: a few hundred milliseconds on a
normal join.

## What people see

- The call panel shows a lock and "End-to-end encrypted" once keys are in place, "Securing the
  call" before that, and a red "Not encrypted, so you can't hear or be heard" if the group
  failed.
- Opening it shows the call code and "Who can hear this call": the group's members with their
  device fingerprints. Anyone holding keys whom the call doesn't show is called out as a warning
  ("Hidden holders").
- A notice when someone's device key is one this client hasn't seen for them before (a new
  device or a reinstall).
- A key holder whose audio this client can't decrypt is called out ("Check encryption"; on the
  phone, "audio can't be decrypted right now"), once their frames have failed for 2 s with their
  microphone live (published, subscribed, not muted). A microphone published in clear is called
  out at once. When someone mutes, deafens, lets go of push to talk or is muted by a moderator,
  LiveKit's SFU stops forwarding their microphone and sends a second of Opus silence of its own
  on it, in clear with its trailer. That fails to decrypt like any frame of the server's ("No
  frame skips decryption"), often before the mute itself arrives, and nothing of theirs follows
  until they speak again. So a failure counts only while their microphone is live, and only once it
  lasts; while they're muted nothing is said of their frames. In the native engine this is
  `FrameState` (`crates/flux-voice/src/e2ee.rs`, `UNREADABLE_AFTER`); the phone's `VoiceRoom`
  does the same. `cargo test -p flux-voice -- --ignored going_quiet_never_reads_as_frames_that_dont_decrypt`
  mutes, quickly mutes, deafens, releases push to talk and moderator-mutes a member of a real
  call; `frames_that_dont_decrypt_while_sent_are_said_to` checks that a member whose frames
  really don't decrypt is called out whenever they send, before and after a mute, until the right
  key comes. The phone's voice test (`ios/scripts/voicetest.sh`) checks both against the desktop's
  side.

## Hidden holders

The server can add a listener to the call's group under any user id. Unless it also puts them in
the call, where everyone sees them, they must be flagged. The desktop (`src/lib/e2ee/hidden-holders.ts`)
and the iPhone apply the same rules:

- The occupants are who the call shows: its participants (the tiles), and the gateway's occupants
  of the channel. The gateway announces a joiner on the same connection, and before, the change
  that adds them, so a real joiner is an occupant before they hold a key.
- A check runs whenever the roster (the newest epoch's) or the occupants change, and when a
  leaving grace runs out.
- A key holder other than this client who isn't an occupant is flagged at once. The one exception
  is someone leaving: they were an occupant and a holder at the previous check, and have stayed a
  holder at every check since. They get 4000 ms from the first check that saw them out of the call,
  for the group to drop them. Still a holder after that, they are flagged.
- Dropping out of the roster ends the exception. A former occupant added back while not shown is
  flagged at once, however briefly they were gone.
- A user id in the roster more than once, this client's included (another device under our id),
  is flagged at once.
- Flags latch. A flagged holder stays in the warning until the person acknowledges it ("Got it"),
  even after leaving the group. A server that adds a ghost, executes, and removes it before any
  grace, again and again under fresh ids, leaves every one of them in the warning. Acknowledging
  clears only the flags of holders no longer hidden or duplicated. One still there stays.
- Known device keys: the first time this client sees a user, their key is just remembered (trust
  on first use). A ghost under a fresh user id is caught by the rules above, not by this. A
  holder's fingerprint is remembered only while they are an occupant and not flagged. A hidden,
  duplicate or own-device holder's key is never recorded, so flagging a ghost once never makes its
  device a known one for the user id it came under.

## Whose connection it is

In a call this client is the signed-in user, never whatever identity the server's token names.
The call's MLS member is created under the signed-in user's id. Every LiveKit room checks its
local identity against the one it must have:

- the voice room, in the native engine: `<userId>` (`JoinRequest.expected_identity`);
- the native stream: `<userId>-stream` (`StreamRequest.expected_identity`);
- the screen room, in the webview: `<userId>`;
- a pop-out's room: `<userId>-viewer`.

The check runs at connect and after any reconnect. LiveKit hands a reconnecting client whatever
identity the server says, so the native engine checks after every room event and the webview on
`Reconnected`. On a mismatch the room is disconnected: the call's join fails or the call ends, the
stream ends, or the screen room or pop-out drops. Frames under another identity are taken as that
person's, and the sender looks its key up by identity. A member's identity would have it send
under their key.

## No frame skips decryption

No client honours server-injected frames or magic-byte passthrough.

LiveKit's SFU injects frames of its own (blank video, Opus silence) ending in a trailer it picks
and sends in each join response (`sif_trailer`). libwebrtc stores that trailer as the key
provider's "uncrypted magic bytes" and hands any frame ending in it, with a known blank payload, to
the decoder without decrypting it. livekit-client's worker does the same, and the Swift SDK
defaults the magic bytes to `LK-ROCKS`. So a malicious server could put frames of its own on a
member's encrypted track, one that already decrypts, and have them played as the member's.

- Native engine: the vendored webrtc-sys (`third_party/webrtc-sys`, `frame_cryptor.h`,
  `frame_cryptor.cpp`) never installs the trailer and sets the magic bytes empty, so every frame
  is decrypted or dropped.
- Webview: the worker patch never stores the trailer, and decrypts every frame
  (`src/lib/e2ee/worker-patch.ts`).
- iPhone: empty magic bytes, and the Swift SDK patched so the trailer is never installed.

`cargo test -p flux-voice -- --ignored frames_the_server_marks_as_its_own_never_skip_decryption`
runs the attack against the native engine. A member's microphone is published from headless Chrome
(sound muted) by `scripts/sif-forger`: properly encrypted for 3 s, then each frame in clear with
the server's trailer, then LiveKit's Opus silence frame with the trailer, then the frame in clear
with `LK-ROCKS`. Under bob's key 75,000 samples decode. In each forged phase none reach the decoder.
With the trailer installed again, the silence frames reach it as the member's (74,880 samples).
Cleartext audio with the trailer or with `LK-ROCKS` doesn't: libwebrtc lets only known blank
payloads skip decryption, and has no default magic bytes. The worker's test
(`worker-patch.test.ts`) shows the same for livekit-client: as shipped, the server's silence frame
with its trailer reaches the decoder on a track marked encrypted. Patched, nothing does.

## Who is heard

The desktop app plays and shows only members of the call's group as of its latest epoch, whatever is
in LiveKit's rooms, and keeps no key anyone outside it could use:

- The call's member (`call.ts`) tells its key sink the group (every member's user id, its own
  included) and its live epochs ("The key schedule") before an epoch's keys go in and whenever
  the live epochs change, and "no group" whenever it is out of one: starting, resetting, failed,
  disposed to rejoin.
- The native engine (`crates/flux-voice`, `VoiceClient::set_e2ee_group`) plays only members'
  microphones: anyone else in the voice room is not played, whatever their frames decrypt under,
  and a member who leaves stops being played at once. With no group, nobody is.
- LiveKit can't forget a key, so a key nobody may use is overwritten with random bytes, in the
  engine and in the webview's screen room (`FluxKeyProvider.retain`): all 16 ring slots of anyone
  who isn't a member any more (under both their screen room identities), and a member's slots
  outside the live epochs ("The key schedule": two while a change goes round, one at rest; a
  departed member's last key no longer than 1.5 s past the shrink). Overwrites are
  made in the order they were decided, so a member who leaves and is back at once keeps their new
  key. A departed member is never re-armed with an old key either.
- In the webview, each key reaches LiveKit's worker once, and an overwrite costs nothing. The
  worker derives every key it is handed, one after another (PBKDF2's 100,000 rounds: 13 ms of one
  core in the macOS webview, 6 ms in Chromium), keeps each participant's ring for as long as it
  runs, and livekit-client hands it every key again whenever a track is published in the room and
  whenever the room (re)connects: up to 16 for each of everyone's two screen room identities (64
  when one member of a call of two went live). `FluxKeyProvider.getKeys` gives it every key only
  when its manager has just taken the provider on, otherwise only keys set while no worker
  listened. The random bytes of an overwrite go in as HKDF key material, which the worker derives
  from at once; the slot's key is as unknowable, and no member's key is HKDF material, so nothing
  decrypts under it.
- Out of the group, a client's own key is dropped: the native engine and the native stream point
  their senders back at the index with no key (`clear_send_key`), so nothing goes out until the
  next epoch is executed, and a stream started meanwhile waits for it. The call panel says
  "Securing the call" then, which is what it is: nobody hears this client, and it hears nobody.
- The server (`crates/server/src/voice_access.rs`) gives LiveKit tokens that last ten minutes, and
  takes anyone who leaves a call (leaving, a drop whose grace ran out, moving, an admin's move,
  being removed from the server or the room) out of both of its rooms through LiveKit's RoomService:
  `<userId>`, `<userId>-stream` and `<userId>-viewer`. LiveKit removes by identity, so a user who
  comes back is never taken out: not once they have been issued a token for the call since the
  leave, have joined it on the gateway, or are in it. That is checked right before each
  RemoveParticipant, and issuing a token waits for a removal of the same user from the same call
  that is under way, so none is issued between a check and its call; a leave and an immediate
  rejoin (the phone's "rejoin from Home's live row") keeps the new sessions. A deleted channel's
  rooms are deleted. Every
  30 seconds it sweeps LiveKit's rooms for anyone who is neither in the call nor holding a token
  issued since they last left it, and takes out whoever is found twice in a row. LiveKit refreshes
  only connected participants' tokens (as they join and every five minutes, ten minutes' worth),
  so someone taken out is locked out once their last token expires, ten minutes at most; until
  then each try back in is cut off by the next sweeps.

## Screen share in the webview

The webview watches screen shares with livekit-client, whose frame encryption worker decides per
participant whether to decrypt from what the server says about their latest track: a server that
announces one unencrypted track for a member turns decryption off for all of theirs, and the worker
then passes their frames to the decoder as they come, along with any frame ending in the server's
"injected frame" trailer. So:

- The worker is patched as it is bundled (`src/lib/e2ee/worker-patch.ts`, applied by a plugin in
  `vite.config.ts`, in development and release builds alike): every remote frame is decrypted,
  whatever the server says, and one that doesn't decrypt is dropped, injected ones included ("No
  frame skips decryption"). The
  patch is written for the livekit-client version `package.json` pins (2.17.1); another version,
  or a worker whose code moved, fails the build.
- The patched worker reports what it decrypted: each track, its sender and the key index. A screen
  share's video and its audio are shown and played only once that report says a frame decrypted
  under a live epoch's key ("The key schedule"), from an identity that speaks for a member of the
  group (`<userId>` or `<userId>-stream`, never `<userId>-viewer`), and stop the moment that's no
  longer so (`src/lib/e2ee/verified-frames.ts`, `stores/voice/verified-screen-share.ts`). The
  server's word that a track is encrypted counts for nothing, and a worker that never reports (one
  left unpatched) shows nothing: the viewer fails closed. Sharers who aren't members aren't listed.
- `node scripts/e2ee-viewer-test/run.mjs` checks it end to end: a private LiveKit, headless Chrome
  with its sound muted, and the viewer built from this code watching six publishers: a member under
  the current key (shown), one sending nothing encrypted, a member whose frames go out in clear on a
  track marked encrypted beside a decoy marked unencrypted, a former member whose key was destroyed
  (none of these three ever reaches the decoder), a former member whose key still decrypts, and a
  member under a key whose slot isn't live (decoded, never shown). `--unpatched` runs the viewer on the
  worker as shipped, to see the attack get through.

## Screen share pop-out

The pop-out window watches the screen room as `<userId>-viewer` and is not a group member. The
main window passes it every live `screen` key of each sender over the app's window channel, with
the group, its live epochs, and the signed-in user's id ("Whose connection it is"). The pop-out
keeps exactly the main window's slots, shows a stream by the same rule, and destroys the keys of
anyone who left and every slot that isn't live.

## Native stream

The desktop app's screen share is published natively as `<userId>-stream` (docs/STREAMING.md). Its
frames use the member's own `screen` key: viewers install every member's `screen` key for both
`<userId>` and `<userId>-stream` (and pass both to pop-outs), and the sender installs its own for
`<userId>-stream` in the stream engine, switching to each new key on `e2ee_execute` as native voice
does. It keeps only the slot it sends with: switching overwrites the others, and so does
dropping its key. Stopping a stream drops its keys, so starting one installs the latest key first.
Out of the group, the stream's sender goes back to no key with voice's ("Who is heard").

# Direct messages

Each account has one DM key, which every computer the account uses holds. A message is sealed with a
conversation key that both people derive from their own key and the other's public key, so each side
reads a conversation for as long as it keeps its keys. Keys live on the computers. The server keeps
the public keys each person has had, and each account's key ring sealed with a backup key that only
the account's computers and its password open (through the vault Athion keeps, "The password"). The code is `src/lib/dm-keys/` (with the message
format in `src/lib/crypto.ts` and the store in `src/stores/crypto.ts`) and
`crates/server/src/routes/keys.rs`.

The iPhone app is a computer of the account like any other ("iPhone", platform iOS, its call
identity's fingerprint): `ios/FluxKit/Sources/FluxDM` is that code ported rule for rule, held to
vectors the desktop's own code writes (`ios/scripts/dm-vectors.mjs`, both ways) and to the desktop's
code in `ios/scripts/dmtest.sh`. Where it differs:

- **Where the keys live.** The record of "On each computer" below is kept in the Keychain, on the
  phone only (never in a backup or on another phone), readable after the first unlock, in an access
  group of the app's own (`<team>.me.athion.flux.keys`, `ios/Shared/DMKeychain.swift`), with the
  vault epoch and the Argon2 cost pins. The device keys' private halves are raw P-256 keys in that
  record, not keys the system won't export; like the desktop's ring, the record is readable by the
  app's own code. Signing out wipes it (a desktop keeps it); a session the server ended keeps it, as
  a desktop does, so the phone can still move its keys to a new password. A phone signed in again
  after a wipe is a new computer, and its old entry stays in the ring until removed on a computer.
  The Keychain outlives deleting the app: the first launch of an install clears what an earlier one
  left (its session, its keys, the extension's copy, its pins); an update moves the record of a
  build before this from the shared group to the app's, its copy left in place first.
- **The notification extension** is entitled to the shared group only, where the app keeps the
  session and a copy of the record for reading (`LocalAccount.forReading`): the keys that open
  messages and the people's, without the phone's device and signing keys, the backup key or the
  versions' seals. It never saves, claims its session, syncs or writes a version, and starts from
  what the app trusts without asking the server (`startOffline`); it reads nothing of the Keychain
  until the app has run in this install. What it can't open says who wrote, not what, and a message
  the account sent itself is never shown as the other person's (as the desktop never notifies of
  one). What it hands the system for a communication notification is who and where, never the text,
  and signing out deletes those donations. It fetches pictures only from the Flux server's own
  profile images (its address, `/api/profile-images/`, no redirect), at most 2 MB, decoded as a
  256-pixel thumbnail of the types the server takes.
- **Signing in and unlocking.** The phone signs in as the desktop does, with the Athion password in
  the app ("A new computer, or cleared data"): its keys are worked out on the phone, Athion gets only
  the authKey (through Flux), and the same keys unlock the DM keys at once. Athion's page in a
  sign-in sheet is still offered; signed in that way, the phone is locked until the password is
  entered in Messages. The Argon2 cost it derives with is pinned as "The cost pin" says, in the
  app's own Keychain group: kept through signing out, cleared only with a new install. It doesn't
  choose or change passwords, or take setup codes: that is the desktop's and athion.me's.
- **What it shows.** As the desktop's DM view, without its local video players for links (a link in a
  DM has no preview on the phone) or forwards; its words say "this phone" for itself.

## What it protects, and what it doesn't

- Protected: what DMs say, from the server and from anyone with its database or its traffic.
- Not protected: who writes to whom, when and how much. The server stores and delivers the messages.
  It can't make one person's message look like the other's, nor show a message twice (v2, "Messages").
- No forward secrecy: the same two keys and conversation always give the same conversation key. Whoever
  later gets a private key, or the password with the server's data, reads everything that key opened.
  A 0.7 recovery key opens the backup versions it sealed (until the server prunes them), and the keys
  in them.
- The password is the way in: whoever has it, or guesses it from a stolen copy of Athion's database
  (each guess an Argon2id run at 128 MiB), reads the account's messages, until the password is
  changed or reset (which drops the vault and ends every other Flux session) and the computers they
  joined are removed (each removal puts a new vault key in the vault): then what they had opens
  nothing written after. A reset by email loses what no computer of the account still has (each one
  that has the keys asks for the new password when it next runs, and keeps them). A hacked athion.me
  could serve a sign-in page that copies the password. These are accepted ("The password").
- The server can't read messages or add a reader to existing keys. It could hand out a key of its own
  as someone's new key: a person is warned when a set-up contact's key changes, nothing is sent to that
  contact until the person accepts the new key, and comparing the safety code shows the swap. A
  contact's first key, and the keys in their history then, are taken on trust. So is whether they set
  up, until a message of theirs says so ("Messages"): until then the server can say they haven't, and
  a key change of someone not set up isn't news (their 0.6 apps change keys), so the server can swap
  their key without a warning, from the start for two people who meet before either sets up. Only
  comparing the safety code catches that. Once a message of theirs says they set up (v2's flag, or the
  mark a set-up account puts in v1's text), that is kept, with the key that message was sealed with.
- With a stolen Flux session token alone (or as the server), someone can't: change a set-up account's
  key (that needs a fresh Athion approval, "A fresh sign-in", which says the one moment a server
  could for someone who joined with a setup code); hand its computers a backup key of their
  choosing (a new backup key is only taken from a version a computer of the account signed, "Trusting a
  version"); put a key into its history that would open messages as the person's; or get a computer
  linked, or link one to an account of their making, without the person typing a code on each of the
  two computers; nor write a version of the backup at all
  (only one of the account's computers, holding the backup key, can: "Writing a version"). They can:
  read who the account talks to and its sealed backup; and send whatever a session can, as before. The token
  of a removed computer stops working when it is removed, and starting over ends every session of the
  account but the one starting over.
- A removed computer that also controls the server can keep the removal from a computer of the
  account that was offline since before it, by hiding every version after it: that computer goes on
  sealing what it sends with the old account key, which the removed computer holds, until it sees a
  newer version. With an honest server, a computer that missed versions it can't check sends nothing
  until the password brings it up to date.
- A removed computer that also controls the server can read what the account's contacts send it
  after the removal too: the server never tells them the account's key changed (it goes on handing
  out the key from before the removal, which the removed computer holds), so they seal to that key.
  Nothing in the contacts' apps can tell: only comparing safety codes shows it, as the account's
  computers work out the code from its new key.
- The webview runs under a Content Security Policy. Each computer's device keys are CryptoKeys that
  can't be exported; the ring and the backup key are readable by script running in the page.

## Keys

- **Account key.** An ECDH P-256 key pair, the same kind as 0.6's. The ring's current key sends; every
  earlier one stays, for reading.
- **Key ring.** `{v: 1, userId, current, keys, devices, removedDevices, contacts, conversationKeys}`:
  the current key's id; every key (`{publicKey, privateKey, addedAt}`, JWKs); the account's computers
  (`{id, name, platform, fingerprint, publicKey, signingKey, addedAt}`); computers removed from it; what
  is kept for each person ("Key changes and the safety code"); conversation keys others re-shared, by DM
  channel id (base64 of 32 bytes, at most 512 per conversation). A ring that doesn't have this shape
  isn't opened.
- **Key id.** base64url (no padding) of SHA-256(x || y) over the public key's point, the 32-byte
  coordinates from the JWK: the same key has the same id however its JWK is written. On the wire and on
  the server a public key is base64 of the JWK's JSON, as in 0.6, and must be a point on P-256.
- **Install key.** A computer's own key for an account from before the account was set up: its 0.6
  identity (IndexedDB `flux-crypto` v1, store `keys`, record `identity`, which is only read), or a new
  key. In 0.6 that identity was whoever's signed in; now the first account signed in after the update
  claims it (`flux-dm-keys`, store `meta`, `legacy-claimed-by`). Another account that used it in 0.6
  still reads its own 0.6 messages on that computer with it, without taking it into its ring.
- **On each computer**, IndexedDB `flux-dm-keys` v1, store `accounts`, one record per user id: the ring,
  backup key and sealed key of the newest version trusted there and its number, the device id and the
  device keys, the install key, what was learned about people and re-shared keys that no version holds
  yet, and whether setup was offered. Signing out keeps it; the keys and decrypted text in memory are
  dropped, and another account signing in gets its own record.
- **Backup key.** 32 random bytes, AES-256-GCM. Each computer keeps it; the backup holds it sealed with
  the vault key and for each computer.
- **Vault key.** V, 32 random bytes; Athion keeps it sealed with the password's unlockKey, and no
  computer stores it ("The password").
- **Device keys.** Per computer and account: an ECDH P-256 key that receives the backup key when that
  changes, and an ECDSA P-256 key that signs the versions it writes. Their private halves are CryptoKeys
  made so they can't be exported (a JWK kept by an earlier build is turned into one on start); their
  public halves are in the ring's computer list.

## Ids

- **A computer's id** is 12 random bytes in base64url: exactly 16 characters of `A-Z a-z 0-9 - _`, as
  both apps make it (`local.ts` newDevice, `Local.swift`). The server takes no other (400): not as the
  computer a session is (`PUT /api/users/me/dm-devices/{id}`), nor in a version's `deviceKeys`,
  `writer` or `removeDevices`, nor in a removal's approval. Every id it holds was made so.
- **Records keyed by an id** (the computers taken in, a version's seals, the entries kept for people
  and the keys counted for them, re-shared keys by DM channel id, the account's replaced and exposed
  keys) are read and written by the record's own entries only. In JavaScript a plain `record[id]` finds
  what every object has for `constructor`, `toString`, `__proto__` and the like, and a plain assignment
  takes `__proto__` for the object's prototype: the desktop looks up with `hasOwnProperty`
  (`primitives.ts` own) and writes with own properties (setOwn), or keeps such a record with no
  prototype. A ring is sealed, so the server can't check the ids it lists, and the server names people
  and DMs: a computer, person or DM named `constructor` is an id like any other (a computer by that
  name is one never taken in, so the version listing it was tampered with), and the desktop and the
  phone read every version the same way.

## Messages

Conversation key = HKDF-SHA-256(ECDH(my private, their public), 32 bytes; salt the DM channel id as
UTF-8; info `flux-dm`) as AES-256-GCM, unchanged from 0.6. Messages are sent with `mlsEpoch: 1` (a
leftover name; nothing else uses it), in one of two formats (`src/lib/crypto.ts`):

- **v2**, to someone set up: `v2:` id `:` sender's key id `:` recipient's key id `:` set up `:`
  base64(12-byte IV || ciphertext || tag), with associated data `flux-dm-message-v2` 0 DM channel id
  0 sender's user id 0 sender's key id 0 recipient's key id 0 id 0 set up 0, where set up is `1` if
  the sender's account is set up (has a key backup) and `0` if not. A message of theirs that a key
  kept for them opens and that says `1` makes them set up on that computer for good, whatever the
  server says from then on, with the key that message was sealed with (the sender's key id it
  names), not the one accepted for them: while they weren't set up, the server could have swapped
  that one quietly. If the server names another key as theirs then, that is a change of a set-up
  person's key, which waits for the person here. The id is a random UUID the sending app chooses,
  and `send_dm {..., id}` has the server store the message under it, once (a malformed id, or one
  already used, stores nothing). A computer opens it only as the message the server delivers: from
  that sender, in that conversation, under that id. So the server can't show one person's message as
  the other's, and can't show a message again: under another id it reads "[a copy of another message,
  so it isn't shown]", and under its own the app keeps one. It still says when each was sent.
- **v1**, 0.6's: base64(12-byte IV || ciphertext || tag), with no associated data. Still read. Sent
  only to someone not set up, whose 0.6 apps read nothing else, and through a server from before key
  backups by a computer that never held the ring. A set-up account puts v2's set-up flag in the text
  it seals: four invisible characters before it (U+2063 U+2060 U+2063 U+2060), then twelve more
  (U+2060 to U+2063, two bits each) for 24 bits of SHA-256(`["flux-dm-setup-mark-v1", sender id]`),
  all of which a 0.6 app shows as nothing. This app strips a mark at the start of a v1 message and
  takes it as the flag only when it is the sender's own: a 0.6 contact who copies a set-up person's
  message into a reply carries that person's mark, not his, and stays on v1. So a server that tells two set-up people
  each that the other isn't set up (keeping them on v1) doesn't keep the flag from travelling: the
  first message each reads from the other pins the other as set up, and from then on they send v2. The server could pass a v1 message off as the other
  person's, or show it twice. A computer that holds the ring never sends v1 to someone set up: if the
  server answers as if it predated key backups (legacy), it refuses to send to them ("Your Flux
  server answers like an older version") rather than drop to v1.

Nothing is shown as text without encryption: epoch 0, plaintext from before Flux encrypted DMs, shows
as unreadable, since the server could make such a message up dated whenever it liked. Production has
none.

## Reading

The candidate keys for a conversation are each of this computer's keys (the ring's and the install
key, the current one first) with the other person's keys it may read with, plus conversation keys
they re-shared. Their keys come from `GET /users/{id}/public-keys`: the current one, then the 64 most
recently seen (the server keeps 256); one that isn't a point on P-256 is skipped. Only keys this
computer took for them itself count: the ones it had when it first met them (their history then, from
the server, or what the backup listed on this computer's first look at the account), each key it saw
for them since while they weren't set up, and each key accepted here. Keys another computer of the
account lists for them later don't, and a computer keeps and writes only the keys it counts, so a
computer about to be removed can't add one that a message forged later opens, there or on a computer
that joins after (the removal writes the remover's keys). These ids are kept on each computer
(`contactKeys`), not in the backup. A message that only another key in their history opens isn't
shown ("[encrypted message - decryption failed]"), and the conversation says a message said to be from
them was sealed with a key they haven't used.

A v2 message names its two keys, so only that pair is tried, with the re-shared keys. A v1 message
names no key, so the candidates are tried in turn, the one that last opened a message in the
conversation first; AES-GCM rejects a wrong key outright. When none opens a message, the other person's
keys are fetched again (at most every 10 s, once for all such messages) before it shows as unreadable.
History, live messages, search and notifications all read this way. People's keys are fetched once per
run; `dm_key_changed` and Retry fetch them again.

## Sending

With this account's current key and the key accepted for the other person. While a set-up person's key
change waits for the person here, the app sends them nothing: the notice takes the composer's place
until the new key is accepted, with or without comparing codes. Asked anyway, the account seals to the
key accepted before, never to one only the server vouches for. A locked computer doesn't send.

Once an account set up, the server takes a DM from it only from a session that is one of its computers
the latest version seals the backup key for (`send_dm` from any other session is dropped, and that
session is answered with an `error` naming the message's id, which the app shows). The app itself
sends nothing from a computer the server's latest version doesn't seal ("Your Flux server's copy of
your keys doesn't have this computer in it": after a restore that lost its joining it points to Put
mine back, else to the password), and a computer is in the account only once a version lists it:
one whose joining write never reached the server asks for the password again, as a new one does,
keeping its keys meanwhile. Not from an
old app (0.6), and not from a fresh sign-in on a removed computer, which still holds the account key of
before the removal and would otherwise send what its contacts read as the account's. Removing a
computer signs out its sessions, but a browser still signed in to Athion signs in to Flux again with
one click; the removal dialog says to sign out of Athion there too. And a computer doesn't show a
message sealed with one of its account's keys dated after a version replaced that key (it records when
each was replaced, by the server's clock, which dates messages too: from the versions it saw, the
version it wrote, or the version that removed it; a key already replaced in the version it joins
from, no later than that version's date; and a key that comes into its ring without sending, in a
version that doesn't name it current or from the server's copy Put mine back takes keys from, no
later than that version's date): "[sealed with a key that was replaced before it was sent,
so it isn't shown]": a v2 message, or a v1 message from someone set up or from this account. That
last case is a key pair a stolen computer wrote into the ring while it was in, never the account's
key: what it makes with it and dates after the key came in opens as nobody's. Keys that come in
honestly without sending (a computer's 0.6 key when it joins, an old computer's key brought back
after a start over, an earlier account key a computer first meets after it was replaced) sealed
only what is dated before. A 0.6
contact's app seals v1 to the key it fetched until it restarts, so a v1 message from someone not set
up is shown all the same (the server can pass any v1 message off as theirs anyway). The server dates
messages, so one that dates a forgery before the removal still gets it shown among the earlier
messages.

## Links and search

The server can't read a DM, so the app doesn't tell it what one says in other ways either. Searching a
conversation fetches its newest 500 messages (`GET /api/dms/{id}/messages/search`) and matches the
decrypted text on this computer: the search words aren't sent. Older apps still add them to the address
as `q`, which the server ignores (a proxy in front of it may still log the address until they update).

Links in a DM aren't sent to the server for a preview. A YouTube, Vimeo, SoundCloud or Spotify link
gets that site's player, built on this computer from the link alone, at the embed address the server
uses for channels (`src/components/chat/embeds/players.ts`). Nothing loads from the site until Play is
pressed; then the site sees the link, as it would if the person opened it. Other links get no preview.
Channel messages, which the server reads anyway, keep its previews. Nor does a DM show embeds, files or
an edit time that arrive with it: the server can't read the message, so it would have made them up.

A sticker travels as text too (`<sticker:ID>`), and its image comes from the server, so a DM never
asks for one sticker's image alone: the first time a DM view has a sticker to show, every image of
the server's set is asked for at once, and only then is it shown; after that they come from the
browser's cache. From then on a change to the set is loaded as it happens, so a sticker added later
isn't first asked for when a DM shows it.

A GIF is sent as its provider's link. Sent in a DM, the provider isn't told (the share call is for
channels), and the app that sent it shows the animation its picker already loaded, from the
browser's cache. Anyone else sees a tile with a title read from the link, and nothing about the GIF
is asked for until they choose Show; then the server is asked for that one link, as a player loads
only on Play.

## Forwarding

A forward into a DM is sealed by the forwarder's app like any DM (`sendDM` with the conversation to
send to): the server sees one more DM. A DM carries only text, so a forward is text in a form any app
reads as it is (`src/components/chat/forward/forwardText.ts`): a line, "Forwarded from noah in
#general, 2026-12-06 17:41 UTC:", then the original's text quoted, its mentions defused so no app takes
it as mentioning anyone. This app shows it as a forward's frame. Files stay behind, since a DM shows no
server files: the dialog says so, and a message with no text can't go into a DM. Who wrote the original,
where, when and what are the sender's word: the frame says "according to noah" when the sender isn't
the author, and doesn't jump anywhere.

A forward out of a DM into a channel gives the server what the DM said, so the app asks first: "This
message is end-to-end encrypted. If you forward it to clips, the server and everyone in clips can read
it." Then it sends the text it decrypted, with the author's name and where and when it was written, as
the forward's snapshot (`forward_message` with `snapshot`). Nothing else of the conversation goes:
no key, no other message. The server can't check any of it. It checks only that the message is in one
of the forwarder's DMs (and keeps who sent that DM, which it knows), stores the snapshot as told
(`told`, with the names), and apps show it as the forwarder's word ("according to tim"), with no jump.

From one DM into another the forward stays end to end, and nothing is asked; whose message it was is
still the forwarder's word.

## Notes to yourself

A person's notes to themselves are a DM whose two people are both them (`POST /api/dms` with their own
id: one per person, made the first time it is opened, the same one after). It lists and reads like any
DM (replies, search on this computer, forwards in and out, stickers and GIFs; DMs have no edits,
deletes, pins or files, so neither do notes), first in the list as the person's name with "You". Its
messages are notes, and only the account's own keys take part:

- **Sealing.** A note is v2, sealed with the account's current key to that same key: conversation key
  = HKDF-SHA-256(ECDH(current private, current public), salt the DM channel id, info `flux-dm`), as
  any conversation key; its header names the current key's id as both sender's and recipient's, and
  set up `1`. Every computer that holds the account's ring derives it, and nothing else can: no other
  person's key is in it, and the server holds no private key of the account. Nothing about how keys
  are made, kept or changed is new for notes.
- **Reading.** Only a v2 note, sent by the account itself, naming one key twice, opened with that key
  as this computer holds it (the ring's keys, its install key): the private half must be here. Never
  with a key the server lists (the account's own keys aren't asked for, `GET /users/{id}/public-keys`),
  nor with a re-shared conversation key (the server refuses key shares in notes, and the app takes
  none, so one a stolen computer wrote into the ring opens nothing). A v1 message names no key and can
  be shown again under another id: in notes it shows as unreadable. As for every message, a note
  sealed with one of the account's keys dated after a version replaced that key isn't shown
  ("Sending"): whoever held that key then (a removed computer, the old password) could have made it.
- **Writing.** Only from a computer that is ready: not one locked ("Unlock this computer"), nor one of
  an account not set up ("Notes to yourself are sealed with your account's key, which isn't set up
  yet"), nor behind a server from before key backups; not one the latest version doesn't seal (as any
  DM), nor while the server's latest version names another key than this computer's (a change it
  couldn't follow, or a server gone back: Put mine back first).
- **The server** takes a note only as the apps seal one: v2, under the id it names, set up `1`, from and
  to the id of the latest version's public key, from one of the account's sealed computers, and none
  before the account set up. It checks and stores in one transaction, dating the note inside it, after
  any version written before (which a version's write dates inside its own), so no note is stored
  dated after the version that replaced its key. A computer that hasn't heard of a rotation or a
  removal yet (its `dm_key_backup_changed` on the way, or its connection down) is refused, with an
  `error` naming the note ("Not sent: your account's key changed just now. Send it again."), and
  sends again once it has the new key: no note of the account's is stored only to be hidden by its
  own computers.
- **Key changes.** A rotation (a password changed or reset), a removal and a start over keep every
  earlier key in the ring, so earlier notes stay readable on every computer that has the ring, and on
  one that joins later with the password; later ones are sealed with the new key. A removed computer
  opens nothing written after its removal. After a start over by a computer that had none of the keys,
  earlier notes come back once a computer that had them is unlocked with the password, which merges
  its keys in; if none is left, they are lost, as other DMs are. Nobody re-shares notes.
- **No contact key.** There is no safety code, Verify, key change notice or unknown-key notice for
  oneself, and the account's own key is never kept as a contact's. The account's key changing isn't
  news to itself (`dm_key_changed` goes to the people it has DMs with, not to the account).
- Nobody is notified of their own note, and notes are never unread. A note goes to the account's
  connections that have the notes open; the others load them when they open them.
- **What it doesn't protect**, as for any DM: when notes are written and how long they are. A stolen
  computer, until it is removed, reads and writes notes as the account's own computers do; once
  removed, and with the server's help, it can still show a note dated before its removal (as any
  message, "Sending"); one sealed with a key pair it wrote into the ring while it was in, never the
  account's key, only if dated before that key came into the computer reading it (the version that
  brought it in; for a computer joining since, the version it joins from).
- **A server gone back.** While the server's database is restored to before a rotation or a removal,
  a computer that never saw that change can store notes under the key it replaced (the server's
  latest names it again). The computers that saw the change don't show them (as they don't show the
  account's other messages sealed with that key then); the computer that wrote them does.

## Modes

Worked out on every gateway connection, per account and computer:

- **legacy**: the server predates key backups (`GET /users/me/dm-key-backup` is a 404). A computer that
  never held the ring is exactly 0.6: the `flux-crypto` identity (made there if missing), uploaded with
  `PUT /users/me/public-key` on every start, and the other person's current key only. A computer that
  holds the ring keeps it and what it accepted for people, and uploads the ring's current key as 0.6
  does, so 0.6 apps keep encrypting to the account's key (nothing is lost when the server is updated
  again). It takes the 404 for an old server only if `GET /users/{id}/public-keys` is a 404 too;
  otherwise it is an error, and the computer carries on as ready.
- **unset**: the account has no backup yet. The install key is uploaded on every start, as 0.6 did; it
  becomes the current key, as 0.6's did. Reading tries every key. A computer that holds the ring never
  takes "no backup" for an answer: the server lost it, or lies, and the computer carries on as ready.
- **ready**: this computer holds a ring it trusts.
- **locked**: the account has a backup this computer can't open (a new computer, cleared data, a removed
  computer). It reads what its own keys open, doesn't send, and asks for the password.

## The key backup

One row per version in `dm_key_backups`, from 1. The server keeps the newest eight and each
computer's newest. With `|` for concatenation
and `0` for a zero byte:

- `data` = base64(IV || AES-256-GCM(backup key, the ring's JSON)), associated data `flux-dm-backup-v1`
  0 user id 0 version (decimal) 0 current key id 0. The ring's `userId` and `current` must match too, so
  a backup can't be passed off as another account's or another version, or with another current key.
- `sealedKey` = base64(IV || AES-256-GCM(K_R, backup key)), associated data `flux-dm-recovery-v1` 0
  user id 0, where K_R = HKDF-SHA-256(the 40 digits as ASCII; salt `flux-dm-recovery-v1`; info the user
  id).
- `deviceKeys[device id]` = base64(temporary public key (65-byte point) || IV || AES-256-GCM(K_D, backup
  key)), associated data `flux-dm-device-v1` 0 user id 0 device id 0 version 0, where K_D =
  HKDF-SHA-256(ECDH(temporary private, device public); salt `flux-dm-device-v1`; info user id 0 device
  id). A fresh temporary key per seal; every write seals it for every computer in the ring.
- `writer`, the computer that wrote it, and `signature`: ECDSA P-256 with SHA-256 by its signing key,
  base64 of r || s, over the UTF-8 JSON array `["flux-dm-version-v1", user id, version, writer,
  publicKey, sealedKey, [[device id, sealed], ...] sorted by device id, data]`.
- `publicKey`, the ring's current public key: the server makes it the account's current key. The first
  version, and an approved key change, add it and `pastPublicKeys` (the ring's other public keys) to
  the key history; other versions only mark keys already there as seen.
- **Writing.** Get the latest version, catch up ("Trusting a version"), and build on the newest version
  this computer trusts. An ordinary write keeps the backup key that opened it, so the vault key and
  every computer go on opening it; removing a computer, starting over and sealing it with a new vault
  key (anchor) make a new one. Sign it, seal it as the next version and `PUT` it with `expectedVersion` the latest. A 409 means
  another computer wrote first: do it all again (up to five times). If the answer to a `PUT` is lost,
  the latest version is checked: if it is this one, the write stands.
- **Merging.** Keys, by id: all of them, but only pairs whose private half belongs to the public half
  (checked with an agreement each way with a temporary key); a copy that doesn't is replaced by one
  that does, so a forged ring can't plant a wrong private key under a real id. People: the later
  sighting of each. Re-shared keys: AES-256 keys only, at most 512 per conversation. Computers: the
  newest version's, without removed ones. Removals: all, so a removed computer never comes back.
  Each computer also keeps its own record of every removal it has seen (`removedDevices`, outside
  the backup), which only grows: a version that lists a removed computer again, or drops a removal,
  brings nothing back there and raises "Your key backup was tampered with", and every ring it goes
  on with or writes carries the removals again. One that seals that computer again is from before
  the removal (the server seals no removed computer): a restore lost the removal, which the computer
  says ("A computer you removed is back") rather than tampering, and removes again. One under an
  account key new to the computer (an approved change it had no part in: a start over by a computer
  that never knew of the removal) that drops a removal isn't tampering either: the removal stays
  there all the same, and goes back with its next write. Nor is the version the password
  opens lacking a removal of a computer it doesn't list: it may be from before that computer
  joined (a restore). So the computer the person removes can't undo an
  earlier removal, nor block, by putting a removed computer back, the writes that remove it. A
  removal is taken only from the version that made it: one that changes the account key (only an
  approved change can) and no longer seals the backup key for that computer; from the version a
  computer joins from, if it no longer seals it. A computer taken in that a version still seals
  stays, whatever its ring says. A removal any other version lists (an ordinary write of a stolen
  computer, before its removal) is tampering and isn't taken: it would drop a computer still in the
  account for good, and every write after would leave it out, which the server refuses. Unless it
  names a computer that version doesn't list and the one before didn't seal: that drops nobody the
  computer counts in (a removal that a start over elsewhere didn't know of, brought back by a
  computer that did; or one the version before only listed, waiting to write itself back in, which
  as removed it never will), and is kept.

## Trusting a version

A computer trusts the version it last opened or wrote. When the server has newer ones, it walks them in
order:

- One that opens with the backup key it holds is trusted: only holders of that key could have sealed it.
- One with a new backup key is trusted only if it is signed by a computer in the ring trusted so far
  that the ring hasn't removed. This computer then opens the new backup key with its device key.
- One so signed with nothing sealed for this computer means this computer was removed, or the account
  started over, only if it also changes the account key, as both do (with an approval): then it
  locks. Otherwise it locks nobody out: this computer keeps its keys and says the backup was tampered
  with. (For a computer joining, a new seal of the backup key replaces the version its key opened too.)
- Anything else isn't trusted, and changes nothing here.

What a trusted version says about the account's computers is checked against what this computer
knows, at every step of the walk. A computer it has taken in keeps the keys it first saw for it,
whatever a later version says: so a computer still in the account (a stolen one, before it is
removed) can't swap another's keys, or its own, so that versions it signs pass as another's or a
removal seals the new backup key to it. Each version's writer is judged by those keys. A computer it
hasn't taken in comes in only from a version that computer wrote and signed itself, its entry signed
by itself (on a walk, the version that seals it, or one the server keeps: a walk that starts past the
version it wrote in, as after a restore, doesn't open that one): a computer joins by writing itself
in, and no computer can add another (though a stolen
one can hand a computer of the thief's its backup key, which then writes itself in: "Computers"). On a
computer's first look at the account (a computer that has taken in no computer but itself,
unlocking with the password), it takes the computers the version it opened seals the backup key for. A computer already
in the account that unlocks again (as after starting over elsewhere) takes in only computers that
wrote themselves in, in that version or in one the server keeps (each computer's newest is kept),
so entering the password can't bring in a computer a version planted. The tampering alert doesn't
offer the password, which can't mend what it is about. Any other computer a version lists is left out, as is any version that changes a
computer's keys; either raises "Your key backup was tampered with" (keys kept, nothing taken), and
the computer writes the account's own version over it, so the server holds the account's ring again.
It writes over, too, a version that lacks an account key it holds (a stolen computer's write that
dropped the old ones): a computer joining from that version, or this one reinstalled, would lose what
those keys open.
One a version lists but doesn't seal for, in a version a computer this one knows wrote and signed, is
that computer's word (one waiting to write itself back in, its joining lost by a restore): it is left
out, and raises nothing. A version whose ring leaves out a computer it seals for was tampered with
too (every version a computer writes seals for no computer it doesn't list), as is one that leaves
out, without a new account key, a computer the version before sealed for: one the version before
only listed (as signed by a computer this one knows) may go, as a computer that doesn't know it
writes it no more. A computer joining starts from an older version its key opens, and walks to it.

If the newest version isn't trusted, the computer stays ready with the keys it has, says "Your key
backup changed in a way this computer couldn't check, so it kept its keys" until the person dismisses
it (offering the password, for an account that started over elsewhere), and writes the account's
own version over it, so the password and the other computers keep working. It doesn't write when
versions between are gone (the server keeps eight): a change it missed can't be told from a forgery, so
it keeps its keys and says so. A version older than the newest trusted here is never taken: an old one
could undo a removal. A computer joining with the password starts from the version its vault key
opens and walks the same way. Each version's number must be the one asked for: one the server answers
under another number counts as missing. Nor does a version dated before the one this computer trusts
(by the server's clock, kept with it as `versionAt`) follow it, whatever its number: it is from a line
the server went back to (a restore, the version under this computer's own number pruned since). The
walk passes it over as missing, and a latest so dated means the server went back ("A server gone
back"). Judged, such a version could pass for the change that replaced this computer's key, dated
before that key was made, and hide every message sealed with it since (found at scale, seed 100397).

## Writing a version

Once an account is set up, the server takes a version only from one of its computers, as itself: the
session says which computer it is (`PUT /users/me/dm-devices/{id}`, signed with the computer's signing
key, "Computers"), a computer says so on every start before it writes, and the version names it as its
writer. And only from a holder of the backup key: each version names the SHA-256 of a write key its
backup key makes (`writeVerifier`; HKDF-SHA-256 over the backup key, salt `flux-dm-write-v1`, info the
user id), and the next write must show that key (`writeProof`). The server keeps only the hash. A
session token alone, or a computer of the account's own that doesn't hold the backup key, can't write.
An approved key change needs only its approval: starting over is for someone who lost the backup key.
No version may seal the backup key for a computer the account removed. A version may seal it for a
computer the latest version doesn't only if that computer is the one writing it: a computer joins by
writing itself in, and one about to be removed can't put a computer of its own in a version (it can
link one, which then writes itself in, as any computer joins: "Computers"). So a computer lists every
computer it counts in, but seals the backup key only for the ones the latest seals and itself: one
the server's copy doesn't seal (its joining lost by a restore) stays listed, so nobody takes it for
left out, writes itself back in while it holds the backup key (it starts sending again only then),
or comes back with the password; and a removal isn't refused for it. And a version leaves
out a computer the latest seals it for only as an approved removal or start over, so an ordinary
write can't lock the others out. The server keeps the newest
version each of the account's computers wrote, besides the newest eight, so a computer still in the
account writing in a flood can't push out all the others wrote. It takes at most 30 versions a minute
from one person, counting only the versions it takes; an approved key change neither counts nor
waits. Refused writes (and ones a newer version beat) count against their session only: after 20 in
a minute it is held off until the minute is over, unless it holds a live approval. So a stolen
session can't spend what the person's computers need, nor hold off the removal that signs it out.

## A server gone back

A computer keeps the hash of the version it trusts (`versionData`). The server's latest is off its
line of versions when it is older by number, or when the server's version under its number (the
latest, or an earlier one) isn't its own and either isn't sealed with its backup key or leaves out a
computer its own version lists: the database was restored from a backup taken before (losing that
computer's joining), and maybe written to since. Numbers alone can't tell. A version under its number
that is another computer's, sealed with its backup key and listing every computer its own lists
(another computer put its version back) is walked like any newer one. Off its line, the computer takes nothing from the server:

- If the server's account key is one the computer holds, the server has gone back. The computer goes
  on sending with its own account key (the server naming another current key isn't a sign that the
  account moved on, then), writes nothing ("Your Flux server has an older copy of your keys than this
  computer"), and offers Put mine back. That writes the version it trusts as the next one on the
  server: its ring, keys and backup key, with the keys, people's keys and re-shared keys of the
  server's copy that it can open, sealed for the computers the server's copy seals that it has taken
  in, and listing the others it trusts (one that joined after the backup the server was restored
  from), which write themselves back in. Keeping the account key, it also takes in, and announces, computers that joined the server's
  copy by writing themselves in, and it shows that copy's write key, as every ordinary write does:
  from a backup key it held before (the last eight are kept on the computer, never used to trust a
  version), or one the copy seals for it; with neither, it says to enter the password instead.
  If the server's account key is another (the restore lost a removal or a start over), putting it
  back is a key change and needs a fresh approval: the removal again of a computer whose removal the
  server lost (signed out again), else a start over. That needs no write key, and leaves out whoever
  joined the restored copy (the removed computer may be among them, under a new id): the person adds
  their own computers again. A server with no backup at all (restored from before the account set
  up) is behind too: Put mine back writes the version as the first again, with a setup approval for
  the same key.
- If the server's account key is one the computer never held, the account moved on in a way it can't
  check (another computer, one that saw a removal this one missed, put its newer version back): it
  keeps its keys, sends nothing ("Your account has a newer encryption key"), writes nothing, never
  offers Put mine back (which would put back a key a removed computer holds), and says its backup
  changed in a way it couldn't check: the password brings it in, by a rotation ("The password").
  Unlocking never takes a computer back to an account key it saw replaced: that is a server gone
  back, which Put mine back mends. So is
  a key it never held but saw replaced, as by its own start over (it records the key it started over
  from): a restore from before the start over. It says the server is behind, sends nothing (the
  server's copy doesn't seal it), and Put mine back writes its version back with a start-over approval
  for its own key, signing the others out again.

On its line, a computer whose server's latest version seals again a computer it removed (the removal
lost by a restore, then the server written to past it) says so ("A computer you removed is back in
your key backup", with Remove it again) and writes nothing else until the person removes it again, an
approved removal like any other. That computer holds the version's account key, so this one keeps
the key's id (`exposedKeys`, on the computer only): it never sends with that key, and never puts it
back. Only a version it checked marks a key so: one it can't check (its seals may be any bytes a
server made) is removed again all the same, but marks nothing for good, and once the server's latest
is again the version this computer trusted then, its "couldn't check" alert goes too. If the server goes back again while this computer trusts such a version, it says the same
instead of offering Put mine back. A removal on a server gone back (that one, or any other the
person makes then) writes the version this computer trusts back on the server without the removed
computer, under the removal's new account key and backup key, in its one approved
write, sealed as an approved put-back is (for the computers the server's copy seals that it has
taken in). A server with no backup at all takes only a setup approval: another computer's Put mine
back comes first.

Taking a version, a computer always keeps every key of the ring it had, so no put-back version costs
another computer a key. A person whose contact's server went back isn't asked to take back a key of
theirs that their computer saw the contact move on from: one it accepted before, one it was shown as
theirs while a change waited and then passed by (their key changed again before the person
accepted), or one their history listed when the person accepted a newer key (`movedOn`, kept on
the computer only; review 9). Such a key named again isn't a change, and what they send is sealed to
the key they accepted. Set up, nobody goes back to an older key (a start over, a removal and a
rotation each make a new one), so this refuses nothing real. What it can't cover: a computer that
never saw the newer key at all (offline through the contact's change, or set up after it), shown
the older one by a server gone back, is offered it as a change, as it would be any key it can't
tell from a real change; comparing codes shows it (the contact's computers have moved on), and it
ends when a computer of the contact's account puts its version back.

## The password

The account's Athion password is the only way a computer gets the DM keys: signing in with it on a
new computer opens the account's messages there, and nothing else is needed or offered. There is no
recovery key and no linking with codes (0.7 had both; see "Moving from a recovery key"). Neither
Flux's server nor Athion's ever gets the password, or anything that opens the keys, with one
exception: an account from before this scheme sends its password once, at the sign-in that moves it
over, through Flux's server to Athion ("An account from before", below).

**Derivation.** Every client (the Flux app, athion.me's own pages, the iPhone app) turns the
password into three keys the same way: `master = Argon2id(NFKC(password), salt, m, t, p, 32 bytes)`,
then HKDF-SHA-256 with an empty salt: Flux's key (`authKey` in Flux; info `athion-auth-flux-v1`),
athion.me's key (info `athion-auth-web-v1`) and `unlockKey` (info `athion-dm-unlock-v1`). The salt
is 16 random bytes per account; Athion's prelogin serves it and the cost (issued: 128 MiB, 3 passes,
1 lane). For a login it doesn't know, prelogin answers a salt made from the login with a server
secret, so the answer doesn't say whether the account exists. Each client refuses a cost below 64
MiB and 3 passes (a server serving a cheap cost would make the key it receives cheap to guess the
password from) or above 1 GiB, 10 passes, 4 lanes, and the Flux app also refuses a cost lower than
one it pinned (the **cost pin**, below). In the browser and the app,
Argon2id is hash-wasm 4.12.0 (WebAssembly; the Content Security Policy allows `'wasm-unsafe-eval'`);
on the iPhone it is the reference implementation, P-H-C/phc-winner-argon2 at tag 20190702 (its
portable `ref.c`, vendored in `ios/FluxKit/Sources/CArgon2` and checked against the release's
SHA-256 by `ios/scripts/vendor-argon2.sh`), held to the same vectors.

**The cost pin** (`src/stores/password.ts`; the phone keeps the same rule). Once Athion takes keys a
computer derived with a cost (signing in, entering, choosing or changing the password, confirming a
change), the computer pins that cost, each of `m`, `t`, `p` capped at the cost it issues (so a server's
made-up success can't pin one that locks it out):

- for the account, by its user id (`flux-kdf-user:<user id>`), and for each of its logins: its email
  and username as the server gives them, and the login as typed (`flux-kdf:<login>`, trimmed and
  lowercased, as Athion matches it). A pin made per login before this rule still holds.
- It only goes up: a new cost raises each of the three to the higher of the two, and nothing lowers,
  clears or forgets it. Not the vault's epoch moving on: the server reports the epoch and could make
  one up, and a password changed or reset is issued the same cost, which the pin never exceeds. Not
  signing out. Only clearing the app's data.
- Before deriving, a computer refuses (WeakKdf, nothing derived or sent) a cost lower in any of the
  three than a pin that holds: signing in, the typed login's; signed in, the account's and its email's
  and username's.

**What leaves the computer.** The Flux app sends Flux's key, and only to Flux's server, which passes
it on to Athion; athion.me's pages send athion.me's key, and only to athion.me. Athion keeps a
verifier for each (scrypt, N 2^15, r 8, p 1, a random salt, over the key's SHA-256) and checks Flux's
routes against Flux's only and its own sign-in and settings against its own only: Flux's key, which
Flux's server sees at every sign-in, signs in to nothing on athion.me (which holds the owner's admin
and member resets). The Flux app never makes athion.me's key (but its hash, once, for an account from
before moving over: below), and nothing else Flux's server relays can set athion.me's verifier
(review 8, R8-5): a password set through Flux (a change, a first password)
sets Flux's verifier and clears athion.me's. The next sign-in on athion.me with that password then
proves it with Flux's key (derived in the page), and Athion emails the account a one-use link
(30 minutes). Opening it asks for the password once more, and Athion sets athion.me's verifier only
if the key that page derives is the one the link was asked for: Flux's server, which has Flux's key
but neither the mailbox nor the password, can't set it, nor make a link the member opens set a key
of its own. (Chosen over encrypting to a key of Athion's pinned in the
app: nothing to pin, ship and rotate in every build, and email is already what a reset trusts; the
cost is one email after a password set in Flux.) If the email doesn't come (mail down or not set
up), whoever runs the Athion server prints the waiting link there (`npm run web-key:link --
<email>`, with shell access only; the emailed copy stops working), so a password set in Flux can't
lock the founder out of athion.me; the link still asks for the password. (Review 9 chose this over
keeping athion.me's verifier while mail isn't set up, which would keep a changed password opening
athion.me.) The printed link sets the key the latest athion.me sign-in asked for, and anyone with
Flux's key can make that sign-in (Flux's server sees it at every sign-in): so the owner gives the
link only to the member, over a channel they trust, right after the member says they just signed in
there, and never to anyone else (review 10). `unlockKey` never leaves the computer and is never
stored.

**The vault.** V, 32 random bytes the app makes the first time an account sets up its DM keys, seals
every key backup version's backup key (`sealedKey`: `"vault1."` then AES-256-GCM under
HKDF-SHA-256(V, salt `flux-dm-vault-backup-v1`, info the user id)). Athion keeps V only sealed with
the unlockKey (`dm_vault`: `"v1." base64url(IV) "." base64url(AES-256-GCM(unlockKey, V, associated
data "athion-dm-vault-v1"))`), which it can't open. A computer holds V only while the person is
signing in or confirming a change, and never stores it, nor the unlockKey: a stolen computer has
neither. V doesn't outlive what it was given for: whoever once had it (a password that got out, a
session that asked for the vault with it, a copy of Athion's database with the password) would open
every later backup with it. So:
- Every key change (removing a computer, starting over, a rotation below) makes a new V with its new
  account key (`prepareKeyChange`). The app confirms the change with the password, makes the change,
  which seals its new backup key with the new V, and then puts the new V in the vault in place of
  the one the confirmation read (`vault-replace`, a compare and swap; `vault` where there is none; if
  another computer's change replaced it meanwhile, only while this change is the newest). In that
  order a failed change leaves nothing to undo, and no V is ever written to a disk. If the vault
  can't be put after the change (the app quit), the vault Athion holds opens nothing the account
  wrote since, and the next time the password is entered on a computer that has the keys, that
  computer sees so and rotates. The epoch stays: no other computer needs to do anything (they get
  the new backup key through their device keys).
- Every password change (in Flux or on athion.me) drops the vault and moves its epoch on, as a reset
  by email does ("A password changed or reset"); the first computer with the keys to get the new
  password rotates.
- A rotation (review 8, R8-2) is a key change that keeps every computer: a new account key and a new
  V, approved by the password (`rotate`). Whoever had the old password could have taken the account
  key with it (a session that opened the vault and the backup); with a new one, nothing sent from
  then on opens with what they took. Contacts are told the key changed, as after a removal.
- A computer never seals the account's keys with a V that doesn't open the latest version, but for
  moving from a 0.7 recovery key (review 8, R8-1): a vault from before a key change, served again
  by a server that kept it (or wrote it back with the authKey it sees), still opens with the
  unchanged password, and sealing with it would hand everything after to whoever had it (the
  removed computer). The app rotates instead, and the account refuses to anchor with a V that opens
  a seal it moved on from (kept as `retiredSeals`) or a version the server still lists.
- Each of those decisions is made on the version it acts on (review 9, R9-1). A server can answer
  two fetches of the latest version differently: an old version sealed with an old V to the check,
  the real one to the write. So the check refuses a "latest" older than the version the computer
  trusts, and anchoring decides again on its own fetch: it takes in a newer version only if V opens
  that very version (and joins only a version V opens), and seals with a new backup key only to
  move off a recovery key, and only while the version the write builds on (the write's own fetch)
  is sealed with a recovery key, not with a vault. Anything else seals nothing with V.

**Signing in.** In Flux: email or username and password. The app asks Flux's server for the salt
(prelogin), derives, and sends the authKey; Flux's server asks Athion (with its app secret, as for
setup codes) and signs the account in, answering the vault with the session. Then, with the same
keys, before they are dropped:
- an account with no key backup sets up: V from the vault, or a new V sealed into the vault at
  Athion; the setup approval is the password itself (a grant for exactly that change);
- a computer that can't open the backup (new, cleared, removed) unlocks with V, from the newest
  version V opens. One that already trusts a version, though, joins a line off its own (the server's
  latest older than that version by number or by date, or another line under its number) or a line
  sealed with a V it saw the account move on from only by a rotation, a new account key and V
  approved by the password (`rejoin`): it can't tell V from one the account replaced on a line the
  server hides from it, so nothing it brings is sealed with V (found at scale, seed 100268, the
  class of R8-1 and R9-1). The same holds for a computer whose "couldn't check" alert the password
  answers, and for anchoring. Unless that line seals again a computer this one removed: then it
  refuses as before, and writes nothing but that removal again, under new keys. Another computer's
  write in first (409) has it try again from the new latest with the same approval (the server takes
  an approval only with the write it approves); a latest back on its own line then joins as
  unlocking does, with no rotation, and the vault keeps its key (nothing was sealed with the new one,
  which in the vault would open nothing, and new computers couldn't join). The cost: the rotation is followed at once by the
  computers that count the rejoining one in; one that doesn't (it started over after the restore,
  dropping the others) can't check the new key and sends nothing until its "couldn't check" alert
  takes the password there too (found at scale, seed 100021);
- a computer that holds the keys checks that V seals the server's latest version (one older than
  the version it trusts, answered as the latest, isn't). If it does but the latest is newer than
  any version this computer took in (another computer started over or rotated,
  which a tampering alert here may have kept from showing), the computer takes it in as unlocking
  does, bringing its own keys into it; if it can't, it says so and goes on asking. If V doesn't
  seal the latest: an account still on a 0.7 recovery key seals the backup with V under a new backup
  key, once (a new vault where there is none); any other (the vault dropped by a password changed
  or reset, an old vault served again, a change cut short) rotates, never sealing with that V.

**An account from before.** An account whose password Athion still keeps as a bcrypt hash (from
before this scheme) moves over the next time its member signs in, in Flux (0.8.5 and later) or on
athion.me, with the password they have and nothing else to do: no new password, no other page, no
extra screen. Signing in runs as for any account and Athion answers 409 `upgrade`. The app then
derives keys from the same password with a new salt and the issued cost (one Argon2id run, which
also gives athion.me's key, of which only its SHA-256 is kept and sent) and sends the password
itself, as typed, with the salt, the cost, Flux's key and athion.me's key's hash
(`POST /api/auth/password/upgrade`; from a session already signed in, `confirm-upgrade`). Flux's
server relays them to Athion's `/api/auth/flux/upgrade` with its app secret. Athion checks the
password against the bcrypt hash, sets both verifiers from the keys (so the same password signs in
on athion.me too), drops the vault (there is none) and moves the epoch on, ending the account's
sessions from before, and forgets the bcrypt hash. The sign-in then goes on as for any account, and
the DM keys set up or unlock with the keys the app derived. A wrong password says so as for any
account; the request counts in the sign-in's limits (from a session, the confirmation's).

Said plainly: that one request carries the password in the clear inside TLS, from the app to Flux's
server and from Flux's server to Athion, as every sign-in to Athion carried it before this scheme
(the bcrypt hash can only be checked against the password itself). Neither server stores or logs
it, and nothing sends it again once the account has moved over. Whoever ran Flux's server hostile at
that moment would have the password, as a hostile athion.me page would have it at any sign-in there
(the accepted risks below). Setting athion.me's verifier from Flux is the one exception to R8-5: the
request proves the password itself, which is all athion.me's own sign-in asks for. Apps from before
0.8.5 never send the password: they say to sign in on athion.me once, where the same happens
(athion.me's sign-in shows even to a browser already signed in on such an account).

**Choosing a password.** Where one is chosen (a member added with a setup code chooses theirs in
Flux, before anything about DM keys; changing it in Settings or on athion.me) the app checks it,
since Athion can't: 12 to 256 characters (after NFKC); not on the bundled list of common passwords
(SecLists' 10k most common and the 12-character-or-longer entries of the NCSC 100k list, 11,195
entries), nor such a password with digits or punctuation added at either end; not one repeated
character or a run of digits, letters or keyboard keys; not containing the username or the email's
local part. No outside service is asked.

**A first password**, for a member added with a setup code: the app keeps a random token T. What
chooses the password is the credential SHA-256(T), sent once, then; at the code's redemption and on
every start until then, the server sees only the commitment SHA-256(credential), which Athion keeps
(for 30 days, once) and checks the credential against. So Flux's server, which sees the commitment,
can't choose the member's password.

**Accepted risks**, said where a password is chosen and here:
- A weak or reused password can be guessed offline from a stolen copy of Athion's database (each
  guess costs an Argon2id run), or used by anyone who has it: they read the account's messages.
- A password reset by email can't open the vault, which Athion then drops: every computer that still
  has the account's keys learns of it and asks for the new password, which moves them to a new vault,
  and nothing is lost ("A password changed or reset"); with none, a new computer can only start
  over, and earlier messages are lost there.
- A hacked athion.me could serve a sign-in page that copies the password. (The Flux app's own
  sign-in sends only the authKey; Flux's server, hacked, could not read the password from it, but
  could from a sign-in page it served, as any page can.)
- An account from before this scheme sends its password once, through Flux's server, as it moves
  over ("An account from before"): a Flux server hacked at that moment would have it.
- A hacked Flux server serves the salt: it could serve one salt to everyone, so the keys it then
  receives can be guessed at together, and it sees Flux's key at every sign-in (which signs in to
  nothing on athion.me, and with which it could replace the account's vault: a denial of service,
  since it can't seal one the password opens, and a vault it puts back is never sealed with). It
  could also guess passwords online through Athion, up to Athion's caps per account (100 wrong keys
  every 15 minutes on checks it calls a keyholder's, and 50 on all others), since it can name any
  address and call any session sealed or proven. The app refuses a lower Argon2 cost than it pinned
  for the account or the login (the cost pin), whatever epoch the server reports; pinning the salt too wouldn't help, since a server that answers "wrong
  password" to the pinned salt makes the app try the one it serves, as a real password change would.
- Online guessing, and holding a member off (review 9, R9-2). Anyone who knows a member's email can
  try passwords through Flux's sign-in, 10 per address every 15 minutes. Wrong ones fill the
  account's shared budget (25), which never refuses a correct key by itself: while it is full, each
  address (/64; two per /48) gets one more wrong try, and a correct password from any address that
  hasn't failed gets in. Only 50 wrong ones in a window, which takes 25 more networks after the 25,
  hold off sign-ins and sessions that haven't proved the password until the window ends: that cap
  stays so a leaked app secret, which can name any address, still gets at most 50 guesses there
  (review 10). In all, anyone without the password or a computer of the account gets about 50
  guesses every 15 minutes through Flux, and 25 through athion.me's own sign-in: about 7,200 a day.
  A computer that holds the keys, and a session that proved the password (signed in with it, or
  entered it since), has its own budget of 10 (the sessions minted on one stolen computer share that
  computer's). Wrong keys from such keyholders also count toward the account's keyholder caps, which
  never hold off one Athion has seen pass a check: while 50 are counted, a keyholder that already
  failed in the window waits it out, and a keyholder that hasn't still gets its check; at 100, which
  bounds a leaked app secret that invents computers, only keyholders seen passing get through (a
  stolen computer would need at least 55 computers planted and failing in one window: five that fill
  the 50, then one wrong key each from 50 more; at ten new ones a day, each announced to the member,
  about six days of planting; review 10, R10-1). The member's own wrong keys count toward those caps
  too. Athion keeps who passed in memory: after it restarts, a computer counts as seen once it next
  passes. So the member can always remove a stolen computer or change the password from a computer
  of hers. Sessions minted from a stolen athion.me sign-in share the
  account's ten new computers a day; one that proved the password claims on its own. A password
  changed or reset ends athion.me's own sessions (a generation on the account, checked on every
  request), so a stolen athion.me sign-in stops minting Flux sessions.

## A password changed or reset

A new password, whether changed (in Flux or on athion.me) or reset by email, drops the vault: Athion
clears it and adds 1 to the account's vault epoch (`dm_vault_epoch`; a setup code claimed over a
password and the one-time upgrade do the same). Whoever had the old password, or V, opens nothing
written from then on. The keys are still on the computers that had them, sealed in the backup with
the old V, which no new computer can now get. So:
- Every other Flux session of the account ends. A change made in Flux signs the others out at once.
  For one made elsewhere, Flux's server keeps the newest epoch it learned for the account
  (`user.vault_epoch`): when any answer from Athion names a higher one (a sign-in with the new
  password, a confirmation, a computer's check), it ends every session of the account but the one
  that just proved the new password, closing their connections. Before a sign-in that doesn't use
  the password (a setup code, the browser sign-in), it asks Athion for the epoch first, so the new
  session isn't ended for a change that came before it.
- A computer whose session ended says so on the sign-in page ("If your Athion password changed,
  sign in with the new one: this computer keeps your messages"). Sign-out keeps the keys on the
  computer ("Keys"). Signing in with the new password on the first one that has them rotates: a new
  account key and a new V, every computer kept, so the old password (and whatever it could have
  taken) opens nothing sent from then on; contacts are told the key changed. On the others, the
  vault then opens the latest version, which they take in.
- Each computer also keeps, with its other data, the epoch at which the password was last entered
  there (signing in, entering it, a removal, start over or rotation confirmed with it, at the epoch
  the vault had then, never a later one). On every start, every reconnect and every ten minutes, it asks Flux's
  server for the vault's status (`GET /api/auth/password/vault-status`, which asks Athion's
  `vault-status` for the session's own account and keeps the answer 30 seconds). A 401 there means
  its session ended: it is signed out as above. An epoch past its own on a computer that holds the
  keys and is still signed in (its move failed, say) means it asks for the new password: a dialog
  once per change, then a notice in conversations and in Settings, Privacy, until it is entered, and
  it says not to reinstall Flux or clear its data there until then.
- A computer asleep through the change asks as soon as it wakes and the app runs, so the question
  comes before a reinstall there could lose anything. What remains lost is what was only on
  computers that didn't run the app again (a disk that died, a computer wiped without opening Flux),
  or whose person never entered the new password, as the accepted risk says.
- The window. A change made in Flux on a computer that has the keys rotates there at once. One made
  anywhere else (on athion.me, a reset by email, in Flux on a computer without the keys) leaves the
  account key as it was until a computer that has the keys gets the new password: contacts go on
  sealing to it meanwhile, and whoever had the old password and took the keys with it before the
  change (a session that opened the vault and then the backup) reads what they send until then. The
  change itself stops any new taking: the vault is dropped, so the old password opens no V from then
  on, and the account's other Flux sessions (and athion.me's) end. The window lasts until the first
  computer with the keys runs the app and the new password is entered there, which each such
  computer asks for at once (on start, every reconnect and every ten minutes).
- Rotations can be forced, as noise. A hostile Flux server can answer a computer that enters the
  password with a vault that doesn't open the latest version, or none, and that computer rotates:
  contacts are told the account's key changed. Nothing is exposed (a rotation seals nothing with the
  vault it was handed), and each rotation takes the password entered on a computer that has the
  keys, so a stolen computer can't make one without the password (and with it, the person's
  password change ends its session). The app neither refuses nor rate-limits rotations: a rotation
  answers a dropped vault, and refusing one would keep in use a key the old password may have
  taken. A server set on denying service has simpler ways (not relaying messages at all).

## Setting up

The first sign-in with the password on an account with no key backup sets it up, with no further
step. The account key is the install key if the account's key history has it, so nothing changes for
anyone, else a new key. The ring starts with it and the install key, and goes up as version 1
(`expectedVersion` 0; a 409 means another computer set the account up meanwhile, and this one opens
it with V instead).

## A new computer, or cleared data

Signing in with the password unlocks it. A computer signed in another way (an iPhone-style browser
sign-in, a setup code, a session from before) shows "Enter your password to unlock your messages" in
place of the composer. Unlocking joins from the newest version V opens: it merges this computer's own
keys (its 0.6 key, keys from before) and adds the computer to the ring; a removed computer comes back
with a new device id. If V opens nothing the account wrote (it is still on a recovery key no computer
has moved, or a reset by email replaced the vault), the computer says so: entering the password on a
computer that still has the messages fixes it; else Start over, and what none of the account's
computers has is lost.

## Moving from a recovery key

An account set up under 0.7 has its backup sealed with its recovery key. The first time the password
is entered on a computer that holds the account's keys, that computer makes V (or opens the one
another computer already put in the vault), puts it in the vault, and writes the backup sealed with V
under a new backup key. From then on the recovery key opens only versions from before, which the
server prunes as usual (it no longer keeps versions apart for earlier seals). Until a computer has
moved the account, a new computer can't open it with the password: it says to enter the password on
one that has the messages. The recovery key, linking codes and their screens are gone.

## Computers

The ring lists each of the account's computers: its id (12 random bytes, base64url), name (its network
name), platform, call identity fingerprint ("Identity", above), device key and signing key. Settings >
Privacy shows them with when each last started (`PUT /users/me/dm-devices/{id}` on every start, which
also makes the session that computer's: a session is one computer, and another id is refused).

Removing one takes a confirmation with the password ("A fresh sign-in"), then one write: a new account
key as the current key, a new backup key sealed with the vault key and for the remaining computers
only, the computer out of the list and into `removedDevices`. The vault key stays the same: the
removed computer never held it, nor the unlockKey (no computer keeps either). The version names it
in `removeDevices`: the server signs its sessions out, closes their connections and refuses its id from
then on (410). The remaining computers take the new backup key with their device keys, without being
asked. The removed one keeps what it could read and opens nothing written after. The people the account
talks to are told its key changed, and send it nothing until they accept the new one.

A stolen computer, before it is removed, holds the backup key: a modified app on it can hand that to a
computer of the thief's, which joins by writing itself in like any other (the app itself hands it to
no one; a new computer comes in with the password). The account's other computers
announce every computer that joins ("A computer was added to your account"), and keep saying so,
across restarts, until the person dismisses it; the tampering and couldn't-check alerts stay the same
way. Removing a computer then names, on the computer that removed it, the computers still in the
account that joined while it was in (as that computer took them in; for computers it took in at
once, on its first look, by when each entry says it was added), until the person dismisses it: "While
Stolen laptop was in your account, this computer joined: ... remove it too in Settings, Privacy." A
computer the thief added isn't removed with the stolen one: the person removes it too.

## Starting over

For an account whose password no longer opens its backup and that no computer of it can move to the
vault (a reset by email, with every computer that held the keys lost). On a locked computer (or one
that can't open the server's copy with any backup key it holds), confirmed with the password, Start
over writes a new ring over the latest version: a new account key and backup key, sealed with the
vault key (the vault's, or a new one put in the vault), plus this computer's own keys and the
people's keys it knows. The version carries `signOutOthers`: the
server signs out every other session of the account, the lost computers' and those of old apps that
never joined its keys (0.6 installs) alike, and closes their connections. Each has to sign in again.
Everyone else keeps reading the earlier messages. This account reads them again when an old computer,
signed in again, is unlocked with the password (it merges its keys in), or when the other person
re-shares them. An old computer that wasn't locked keeps its keys and says it couldn't check the
change; the password brings it in. A computer that was removed comes back under a new id (the server refuses the old one), and
keeps its old id among the removals it knows, so the ring it starts over with carries that removal as
every other computer's does (none takes it for tampered with). Under its new id it is no member of the
ring it trusts: a version it finds sealed for its old id only is its removal, not its being left out,
even when it learns of the removal while walking to it.

## A fresh sign-in

Setting up, starting over, removing a computer and rotating change the account's key, so the person
confirms with their password first. The app makes the new account key, then sends Flux's server the
authKey with the change it names (`POST /api/auth/password/confirm {authKey, binding: {action,
deviceId?, keyId}}`: set up, start over, remove that computer, or rotate, to the key with that id). Flux's server asks
Athion whether the authKey is this account's (by email, with its app secret, as sign-in does) and,
only then and within the per-computer approval budgets ("Server"), hands the app a grant for that
change, with the vault. The password never leaves the app; Athion's page is no longer opened for it.
A stolen session token can't confirm anything: it doesn't have the password. The app sends the grant
in `x-flux-reauth` with the version.

The server holds that line: once an account has a backup, a version whose key differs from the
current one is refused with 403 `{"reauth": true}` unless it carries a grant that is unused, less than
five minutes old, was issued to this user's same session, and names exactly that change: a removal
of the one computer the version removes, a start over (which signs out the other sessions), or a
rotation (which removes nobody and seals for every computer the latest sealed for), to the version's
key. A grant is checked and used up in one step, by the change it allowed. Grants live in
the server's memory, so a restart drops them. Setting up needs one too: it sets for good the key the
person's contacts warn about from then on, so a stolen session mustn't choose it. Its approval names
the key setting up will use, chosen before it: this computer's 0.6 key when the account has used it
(nothing changes for anyone), else a new one.

Dev builds also offer Approve locally (dev), as the login page offers Sign in locally: it calls
`POST /api/auth/test-reauth`, which exists only on servers with a `test-` or `e2e-` auth secret.

Someone who joined with a setup code (docs/ARCHITECTURE.md, "Authentication") has no Athion
password until they choose one, and Flux asks them to before anything about DM keys: the app checks
it against the rules ("The password"), derives with a new salt, and sends
`POST /api/auth/password/first {passwordToken, salt, kdf, authKey}`, the token being the SHA-256 of
the password token the code's redemption registered (it lives only on the computer that typed the
code). Athion takes it once, while the account has no password. A Flux server already compromised
when the code is typed could keep that hash and choose the member's first password itself; once they
have one, it can't. The code's pass, which approved setting up in 0.7, is gone with the recovery key.

Someone who joined with a code in 0.7 holds no password token, and has no password either: the vault
status says so (`noPassword: true`), and in place of asking for a password they don't have, the app
says "Choose a password to read your messages" and asks for the setup code they were sent (a new one
from the owner). `POST /api/auth/setup-code/claim {code, passwordToken}` spends it for the session's
own account only, with a new token's commitment, and signs nobody in; then the password is chosen as
above, and the DM keys follow with it. The code is the proof, as at sign-in: the session alone can't
choose the password. (The phone signs in only through Athion's page, which takes a password, so it
never has such an account.)

## Key changes and the safety code

For each person, the account keeps the key last accepted for them, whether they are set up, the keys
seen for them, and whether codes were compared for that key. It is kept on the computer until a backup
version holds it, so a write already under way can't drop it, and it is checked in every mode, against
the ring and the computer's own record. A first sighting is kept quietly, with their history then.
While someone isn't set up (in 0.6, computers and reinstalls take turns at the key), each key they show
is kept. Once they are set up, that is for good, and their key changes only when they start over or
remove a computer. Setting up under a key never seen for them (not one of their 0.6 computers' keys)
warns like a change: any other key, or a "not set up" with another key, waits for the person here. The
conversation then says "Alice's encryption key changed" in place of the composer, with Accept new key
and Compare codes, and nothing is sent to her until one of them accepts the key the notice shows. The
account itself refuses meanwhile, not only the app: it seals nothing for her, to the new key or to the
one accepted before (which a computer she removed may still hold), and re-shares nothing to her.
A key accepted on another of the account's computers arrives with the backup. Each entry is signed by
the computer whose view it is (`by`, `sig` over the account, the person, the key, whether they set up,
when it was seen and the signer: `flux-dm-contact-v1`), so a computer takes another's entry only from
a computer of the account it knows and that wasn't removed, and, if the entry changes what it keeps,
only for a key the server lists for that person: a key a stolen computer makes up, or writes in
another computer's name, is taken by nobody, on a first look at the account or after. The entry is
taken quietly only for someone this computer hasn't met. For someone it has, it keeps the key it
accepted and, if the other is newer, asks the server again: a change of their key the server names
waits for the person here, as any change does, so the notice's Accept new key and "The codes match"
act on the same key, the one the server names and the code is worked out for. Accepting on one
computer doesn't accept on the others, so a computer about to be removed can't leave behind a key
that a server could hand out later. Once a computer is removed, what it kept for people is dropped:
a computer that took such an entry (when the server listed its key) keeps it as its own, with the
keys of theirs it opened messages with, whatever the server lists since (a restore can take their
newer keys out of its list); one that never took it keeps it only while the server names that key
as theirs, and a computer joining after takes it from nobody's word but the server's. A version that leaves someone out (a computer that couldn't take
another's entry writes none) costs nobody what they keep: they write it back. Accepting a key here
takes that computer's keys for them too ("Reading"). Neither computer writes its own view of that
person over the other's until it has something new to write. Until it is removed, a stolen computer
can still write, in its own name, a key the server lists for someone (an older one of theirs) into a
new computer's first look: comparing codes shows it.

**An entry names its own key** (`account.ts` namesItsKey; review of 2026-12-09, D1). An entry's
`keyId` must be the key id ("Keys") of its own `publicKey`, worked out from it exactly as every key id
is: base64url of SHA-256(x || y) over the JWK the server's base64 holds (`kty` `EC`, `crv` `P-256`);
a `publicKey` that isn't one names no key. Every entry an app makes does. One that doesn't was
tampered with: a stolen computer, before it is removed, writes a key of the thief's under the id of the
key accepted for someone (the same id, so it looks like no change), and a server naming an older key of
theirs that the computer still counts then gets what is sent sealed to the thief's key, that key kept
as theirs (so the thief writes as them), and every earlier conversation key re-shared to it. Comparing
codes doesn't show it: the code is the server's current key's. So every computer, wherever an entry
is taken, kept, signed or used, checks it, and on one that doesn't name its key raises "Your key
backup was tampered with" (`tampered`):

- **Taking a ring** (a version on a walk, on a first look, or the ring in use): such an entry isn't
  taken, and what this computer keeps for that person stays, as for any entry it can't take.
- **What it keeps.** Before taking a ring, and wherever it uses the entry it keeps for someone
  (sealing to the accepted key while the server names an older one, re-sharing, keeping a key that
  opened their message or that it sealed to, taking them as set up from their message), one that
  doesn't name its key (kept by an app from before this check) is dropped from its record, the ring
  it trusts and the ring in use. That send waits (`SendHeld`), that share is refused, and nothing is
  kept; the computer then knows them by what it has left, or from the server as on a first sighting.
- **Keeping or signing an entry, or taking a removed computer's over:** never one that doesn't name
  its key. A key kept for someone is found by the id worked out from each key the entry holds (its
  `publicKey`, its `opened`), never by the id the entry says its key has.
- **Writing:** no version a computer writes holds such an entry, whatever built the ring, and a latest
  version that holds one is written over (as a version tampered with is), so a computer joining from
  it, or an app from before this check, finds none.

The safety code is 30 digits in six groups of five, by the call code's formula over SHA-256("flux-dm-
safety-v1" 0 id1 0 key1 id2 0 key2): the two people ordered by user id, their current keys as 65-byte
points. Both see the same code; it changes when either key changes. Verify, in the conversation's
header, shows it at any time; it is there while this computer holds the account's key (ready or not
yet set up), not while it is locked or the server predates key backups. A code is worked out for one key
of theirs, and "The codes match" accepts that key and no other, marking it verified: if their key
changes while the dialog is open, the new one waits for its own code. It accepts it when no change
waits too: the server names as theirs a key this computer took for an older one of theirs, and sends
went on to the one accepted. That is how a computer gets off a key a lying server handed it at first
sight (their own key, listed then, looks older), once the server is honest again: its code doesn't
match theirs until then.

## Re-sharing history

After someone's key changed: Compare codes, then "The codes match", which accepts the key and offers
Share earlier messages. Nothing is shared without that, and sharing accepts nothing. Sharing seals every
conversation key this computer can derive for the other person's earlier keys (each of its keys with
each of their keys seen here but the new one, plus keys re-shared with it; at most 256) under the
conversation key with the key accepted for them, never one only the server vouches for: base64(IV ||
AES-256-GCM(that conversation key, `{keys: [base64 of each raw 32-byte key]}`)), associated data
`flux-dm-reshare-v1` 0 DM channel id 0 sender id 0 recipient's key id 0, sent with `POST
/dms/{id}/key-shares`. The other person's computer hears `dm_key_share` (or looks when the conversation
opens), opens the newest 16 shares from that person with keys seen for them, takes only a list of up to
256 AES-256 keys from each (anything else is dropped whole), keeps at most 512 per conversation, and
puts them in its ring. A re-shared key doesn't say which of this account's keys it pairs with, so a
message it alone opens isn't checked against when this account's keys were replaced ("Sending"): a
removed computer that kept such a key could, with the server's help, show the account a message as
the other person's dated after the removal.

## Moving from 0.6

The server updates first. From then on it keeps the public keys each user uploads until they set up
(`dm_public_keys`, seeded once with each user's key). The first updated computer of an account claims
its 0.6 identity, reads with every key and keeps uploading its key until the account is set up; setup
adopts that key when the key history has it, so nothing changes for anyone. The account's other
computers find the backup, are locked, and merge their 0.6 keys in when unlocked. Nothing stored is
rewritten or deleted.

With 0.6 apps still in use:

- A 0.6 computer of a set-up account: its `PUT /users/me/public-key` is answered 409 (0.6 only logs it)
  and not recorded, so computers no longer take turns at the account's key, and a stolen session can't
  slip in a key that would open messages as the person's. Once the account set up, what any of its 0.6
  apps sends reaches nobody, whenever that app was installed: the server drops a set-up account's DMs
  from any session that isn't one of its sealed computers ("Sending"), and 0.6 never says which
  computer it is. The 0.6 app still shows them as sent. Messages the server marked as from an old app
  before (`fromOldApp`) show as "[sent from an old version of Flux, so it can't be read]", whatever key
  opens them. It can't read messages sealed with the account key until it updates.
- A 0.6 contact reads and is read as before: it uses the current key, which setup keeps. It keeps the
  key it fetched until its app restarts, so after a removal the removed computer may read what that
  contact sends until then.
- DMs from 0.6 apps of an account that hasn't set up are taken as before. The mark on older messages
  is the server's word, like the rest of what it says about who sent what: it only ever hides a message.
- A 0.6 contact may lose older history if setup ran on a computer other than the one that started last,
  as with any reinstall in 0.6.
- On a computer two accounts shared in 0.6, the first to sign in takes the install's key into its ring;
  the other reads its own 0.6 messages there with it, on that computer only.
- If the server is rolled back to a build from before key backups, set-up computers keep their rings
  ("Modes"), so what is sent meanwhile stays readable after it is updated again.

## Server

Tables: `dm_public_keys(user_id, public_key, first_seen, last_seen)`, at most 256 per user, the most
recently seen and the current one; `dm_key_backups(user_id, version, public_key, sealed_key,
device_keys, data, created_at, writer, signature)`, pruned as above; `dm_devices(user_id, id,
created_at, last_seen)`; `dm_removed_devices(user_id, device_id, removed_at)`; `dm_key_shares(id,
dm_channel_id, sender_id, recipient_id, data, created_at)`, the newest 16 per DM and sender; and
`session.dm_device_id`, the computer a session is.

| Route | Answer |
| --- | --- |
| `PUT /api/users/me/public-key {publicKey}` | 0.6's upload. Until the account has a backup, recorded and made the current key; then 409, not recorded. People with DMs with the user hear of a change at most once every two seconds (a run of changes once at once and once at the end). |
| `GET /api/users/{id}/public-key` | `{publicKey}`, the current key only (0.6). |
| `GET /api/users/{id}/public-keys` | `{current, setUp, keys: [{publicKey}]}`, most recently seen first. |
| `GET /api/users/me/dm-key-backup[?version=n]` | `{backup}`: `{version, publicKey, sealedKey, deviceKeys, data, createdAt, writer, signature}`, or null before the first; 404 for a version that doesn't exist (or was pruned). The caller's own only. |
| `GET /api/users/me/dm-key-backups` | `{versions: [{version, sealedKey, createdAt}]}`, newest first. |
| `PUT /api/users/me/dm-key-backup {expectedVersion, publicKey, sealedKey, deviceKeys, data, pastPublicKeys, writer, signature, writeVerifier, writeProof?, removeDevices?, signOutOthers?}` | Once set up, only from the session of the computer named `writer` and with the write key of the latest version's backup key (`writeProof`), unless an approved key change (403 otherwise); no seal for a removed computer, a new seal only for the writer, and none the latest had left out unless an approved key change (400); 30 versions taken a minute per person, approved key changes aside, and 20 refused a minute per session, then 429 for the rest of the minute unless the session holds a live approval. `{version}`, or 409 `{error, version}` with the latest. Keys up to 1 KB and points on P-256, data up to 1 MB, up to 64 computers and 256 past keys; device ids 16 characters of base64url ("Ids"); signatures up to 256 characters. The first version, and once set up a new `publicKey`, need a grant in `x-flux-reauth` for that change, else 403 `{error, reauth: true}`; `removeDevices` and `signOutOthers` only with one (else 400). `signOutOthers` signs out every session of the user but the caller's. |
| `POST /api/auth/password/prelogin {login}` | `{salt, kdf}` from Athion, for any login (Athion answers a made-up salt for one it doesn't know). |
| `POST /api/auth/password/login {login, authKey}` | Signs in: `{user, token, vault: {dmVault, epoch}}`; 401 `invalid`, 409 `upgrade` (an account from before: the app then sends `upgrade`). |
| `POST /api/auth/password/upgrade {login, password, salt, kdf, authKey, webKeyHash}` | An account from before moving over as it signs in ("An account from before"): the password as typed, relayed once to Athion's `/api/auth/flux/upgrade` (never stored or logged), and keys the app derived from it with a new salt. Then signs in as `login` does. 401 `invalid`; 400; 429 `busy`, all counted as `login`'s. |
| `POST /api/auth/password/confirm-upgrade {password, salt, kdf, authKey, webKeyHash}` | `upgrade` for a session already signed in to an account from before (its `confirm` answered 409 `upgrade`): `{vault}`, the session kept and proven, the account's other sessions ended; 401 `invalid`; counted as `confirm`. |
| `POST /api/auth/password/confirm {authKey, binding?}` | `{vault, grant?}`: with `binding` (`setup`, `start-over`, `remove` naming the computer, or `rotate`, and the new key's id), a grant for exactly that change by this session, within the approval budgets; 401 `invalid`. Athion is told the session, and whether its computer is sealed in the latest version: wrong passwords from any other session share one budget per account. |
| `POST /api/auth/password/vault {authKey, dmVault, epoch}` | Keeps the account's first vault at Athion; 409 `exists` (another computer kept one) or `epoch` (a reset by email since). |
| `POST /api/auth/password/vault-replace {authKey, dmVault, current}` | Replaces the vault (`current`, as this computer read it) with a key change's new one; 409 `changed` if it isn't `current` any more. The epoch stays. |
| `GET /api/auth/password/vault-status` | `{epoch, vault}` for the session's own account, and `noPassword: true` when it has no password at all, from Athion, kept 30 seconds (dropped when the vault is kept or changed through this server); 30 a minute per session, then 429 `busy`; not a password check, so the approval budgets don't count it. An epoch above the one this server knew ends every session of the account, this one too: 401 `password_changed` ("A password changed or reset"). |
| `POST /api/auth/password/change {oldAuthKey, salt, kdf, authKey}` | Changes the password: Athion drops the vault, moves its epoch on (`{epoch}`) and clears athion.me's own sign-in key, and every other session of the account ends. |
| `POST /api/auth/password/first {passwordToken, salt, kdf, authKey}` | A setup-code member's first password (`passwordToken` the credential, checked against the commitment), for the session's own account; athion.me's own sign-in key stays unset; 410 `invalid`, 409 `has_password`. |
| `POST /api/auth/setup-code/claim {code, passwordToken}` | A setup code typed while signed in (an account with no password, from 0.7): spent for the session's own account only, with the new token's commitment; `{passwordToken}` (whether Athion kept it); signs nobody in; another account's code is 404, as a wrong one. |
| `POST /api/auth/test-reauth {action, deviceId?, keyId}` | `{status: "complete", grant}` for that change without the password; test deployments only (404 otherwise). |
| `PUT /api/users/me/dm-devices/{id}` | This computer started; the session becomes its. 400 for an id that isn't 16 characters of base64url ("Ids"), 409 if the session is another computer's, 410 if this one was removed. At most 10 new computer ids a day that aren't sealed in the latest version, shared by the sessions that never proved the password (429 `busy`), so sessions minted from a stolen athion.me sign-in can't each claim a computer and its budgets; a session that proved it (signed in with it, chose the first one, or Athion took a key from it since) claims on its own allowance, which those can't use up. The app, refused, claims again before it next writes the keys: by then a session that entered the password to unlock is proven (review 9, R9-2). |
| `GET /api/users/me/dm-devices` | When each computer last started. |
| `POST /api/dms/{id}/key-shares {data}`, `GET` | The DM's two people only; once the sender's account set up, `POST` only from one of its computers the latest version seals (403 else), as for sending, and never in notes to yourself (400); `GET` gives the shares kept for the caller, oldest first. |
| `POST /api/dms {userId}` | The DM with that person, made once; with the caller's own id, their notes to themselves ("Notes to yourself"). |
| `send_dm` (gateway) into notes to yourself | Taken only as v2 under the id it names, set up `1`, from and to the latest version's key, from a sealed computer, and checked and stored in one transaction; else an `error` naming it. |

| Event | To |
| --- | --- |
| `dm_key_changed {userId}` | Everyone with a DM with the user, when their current key changes (a 0.6 upload or a backup) and on their first backup. |
| `dm_key_backup_changed {version}` | All the user's own connections. |
| `dm_key_share {dmChannelId}` | The other person in the DM. |
