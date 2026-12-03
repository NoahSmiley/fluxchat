# End-to-end encrypted calls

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

Chat messages are not covered here (DMs have their own scheme in `src/lib/crypto.ts`).

## Pieces

| Piece | Where | Job |
| --- | --- | --- |
| Protocol core | `crates/flux-e2ee` (Rust, built native and to WASM) | MLS group per call, frame keys, call code |
| Relay | `crates/server/src/e2ee.rs` | Orders group changes, relays opaque MLS messages. Never sees a key. |
| Client | `src/lib/e2ee/` (TS + the WASM build) | Runs the call's MLS member, hands frame keys to LiveKit |
| Native voice | `crates/flux-voice` | Encrypts and decrypts voice frames with the keys it is given |

## Identity

- Each device has an Ed25519 signing key, made on first use and kept on the device (IndexedDB
  in the app's webview). It never leaves the device.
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
  default PBKDF2 (salt `LKFrameEncryptionKey`), which matches on Rust, JS and Swift.
- Key index = `epoch mod 16` (LiveKit's default key ring of 16). Receivers pick the key by the
  index each frame carries, so old and new keys both work during a change.
- A sender with no key sends nothing that can be heard (LiveKit drops the frame). Calls fail
  closed.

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
2. Someone leaves (leave, disconnect, moved to another channel, removed by an admin, room
   deleted): their remove waits. A waiting add for someone who left is dropped.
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
   member starts sending with its new key. Then the next waiting change, if any, goes out.

If no commit arrives within 3 s, the server sends the proposals again. If every member leaves
mid-change, the group ends; if adds are still waiting, the first waiting joiner gets
`e2ee_create` and the rest are added to the new group.

A client that can't process a commit or welcome sends `e2ee_reset` with a fresh KeyPackage. The
server queues its removal and re-addition as one change.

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
  device fingerprints. Anyone in the group who isn't in the visible participant list is called
  out as a warning.
- A notice when someone's device key is one this client hasn't seen for them before (a new
  device or a reinstall).

## Screen share pop-out

The pop-out window watches the screen room as `<userId>-viewer` and is not a group member. The
main window passes it the current `screen` keys for the senders over the app's window channel.

## Native stream

The desktop app's screen share is published natively as `<userId>-stream` (docs/STREAMING.md). Its
frames use the member's own `screen` key: viewers install every member's `screen` key for both
`<userId>` and `<userId>-stream` (and pass both to pop-outs), and the sender installs its own for
`<userId>-stream` in the stream engine, switching to each new key on `e2ee_execute` as native voice
does. Stopping a stream drops its keys, so starting one installs the latest key first.
