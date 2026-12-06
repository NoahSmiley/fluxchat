# End-to-end encryption

Calls and direct messages in Flux are end-to-end encrypted: the server, LiveKit and anyone who
gets into the homelab carry them but cannot read, hear or see them. Text channels are not
(docs/ARCHITECTURE.md, "Messages, files and search"). The two use different schemes: a call is an
MLS group that lives as long as the call (the first part below); a conversation's messages stay
readable for good, so each account has a long-lived DM key, backed up under a recovery key (the
second part, "Direct messages").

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

Chat messages are not covered by this part; direct messages have their own scheme ("Direct
messages", below).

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
  default PBKDF2 (salt `LKFrameEncryptionKey`), which matches on Rust and JS.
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

# Direct messages

Each account has one DM key, which every computer the account uses holds. A message is sealed with a
conversation key that both people derive from their own key and the other's public key, so each side
reads a conversation for as long as it keeps its keys. Keys live on the computers. The server keeps
every public key each person has had, and each account's key ring sealed with a backup key that only
the account's computers and its recovery key open. The code is `src/lib/dm-keys/` (with the message
format in `src/lib/crypto.ts` and the store in `src/stores/crypto.ts`) and
`crates/server/src/routes/keys.rs`.

## What it protects, and what it doesn't

- Protected: what DMs say, from the server and from anyone with its database or its traffic.
- Not protected: who writes to whom, when and how much. The server stores and delivers the messages.
- No forward secrecy: the same two keys and conversation always give the same conversation key. Whoever
  later gets a private key, or a recovery key with the server's data, reads everything that key opened.
  An older recovery key opens the backup versions it sealed, and the keys in them.
- The server can't read messages or add a reader to existing keys. It could hand out a key of its own
  as someone's new key: a person is warned when a set-up contact's key changes, and comparing the safety
  code shows it. A contact's first key is taken on trust.
- The webview has no Content Security Policy, so a script injected into it could read the key ring.

## Keys

- **Account key.** An ECDH P-256 key pair, the same kind as 0.6's. The ring's current key sends; every
  earlier one stays, for reading.
- **Key ring.** `{v: 1, userId, current, keys, devices, removedDevices, contacts, conversationKeys}`:
  the current key's id; every key (`{publicKey, privateKey, addedAt}`, JWKs); the account's computers;
  computers removed from it; the key last accepted for each person (`{keyId, publicKey, setUp,
  seenAt}`); conversation keys others re-shared, by DM channel id (raw, base64).
- **Key id.** base64url (no padding) of SHA-256(x || y) over the public key's point, the 32-byte
  coordinates from the JWK: the same key has the same id however its JWK is written. On the wire and on
  the server a public key is base64 of the JWK's JSON, as in 0.6.
- **Install key.** A computer's own key for an account from before the account was set up: its 0.6
  identity (IndexedDB `flux-crypto` v1, store `keys`, record `identity`, which is only read), or a new
  key. In 0.6 that identity was whoever's signed in; now the first account signed in after the update
  claims it (`flux-dm-keys`, store `meta`, `legacy-claimed-by`) and another account there gets its own.
- **On each computer**, IndexedDB `flux-dm-keys` v1, store `accounts`, one record per user id: the ring
  as last opened, the backup key, the newest backup version seen, the device id and device key, the
  install key, people's keys seen before the account had a ring, and whether setup was offered. Signing
  out keeps it; the keys and decrypted text in memory are dropped, and another account signing in gets
  its own record.
- **Backup key.** 32 random bytes, AES-256-GCM. Each computer keeps it; the backup holds it sealed by the
  recovery key and for each computer.
- **Recovery key.** 40 random digits, never stored by Flux ("Recovery key").
- **Device key.** Per computer and account, ECDH P-256. Its public half is in the ring's computer list,
  and a changed backup key reaches the computer sealed to it.

## Messages

Unchanged from 0.6. Conversation key = HKDF-SHA-256(ECDH(my private, their public), 32 bytes; salt the
DM channel id as UTF-8; info `flux-dm`) as AES-256-GCM. A message is base64(12-byte IV || ciphertext
|| tag), sent with `mlsEpoch: 1` (a leftover name; nothing else uses it). Epoch 0 is base64 plaintext
from before Flux encrypted DMs (11 February 2026); it is shown as text only when dated before
12 February 2026. A plaintext message dated later could only come from the server, and shows as
unreadable.

## Reading

The candidate keys for a conversation are each of this computer's keys (the ring's and the install
key, the current one first) with each public key the other person has had (`GET
/users/{id}/public-keys`: the current one, then the most recently seen), plus conversation keys they
re-shared. A message names no key, so they are tried in turn, the one that last opened a message in the
conversation first; AES-GCM rejects a wrong key outright. When none opens a message, the other
person's keys are fetched again (at most every 10 s, once for all such messages) before it shows as
"[encrypted message - decryption failed]". History, live messages, search and notifications all read
this way. People's keys are fetched once per run; `dm_key_changed` and Retry fetch them again.

## Sending

With this account's current key and the other person's current key. A locked computer doesn't send.

## Modes

Worked out on every gateway connection, per account and computer:

- **legacy**: the server predates key backups (`GET /users/me/dm-key-backup` is a 404). Exactly 0.6: the
  `flux-crypto` identity (made there if missing), uploaded with `PUT /users/me/public-key` on every
  start, and the other person's current key only. Nothing is asked.
- **unset**: the account has no backup yet. The install key is uploaded on every start, as 0.6 did; it
  becomes the current key, as 0.6's did. Reading tries every key.
- **ready**: this computer holds the account's ring.
- **locked**: the account has a backup this computer can't open (a new computer, cleared data, a removed
  computer). It reads what its own keys open, doesn't send, and asks for the recovery key or linking.

## The key backup

One row per version in `dm_key_backups`, from 1, never deleted. With `|` for concatenation and `0` for
a zero byte:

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
- `publicKey`, the ring's current public key: the server makes it the account's current key, and adds it
  and `pastPublicKeys` (the ring's other public keys) to the key history.
- **Writing.** Get the latest version, open it (with the computer's backup key, else its device key),
  merge in what this computer has, seal it as the next version and `PUT` it with `expectedVersion` the
  latest. A 409 means another computer wrote first: read the latest again and merge again (up to five
  times). A computer never takes a version older than the newest it has seen: an old one could undo a
  removal.
- **Merging.** Keys, by id: all of them. People's keys: the later sighting of each. Re-shared keys: all.
  Computers: the newest version's, without removed ones. Removals: all, so a removed computer never
  comes back.

## Recovery key

40 decimal digits, each from a random byte below 250 (bytes 250 to 255 are drawn again), so all digits
are equally likely: log2(10^40) = 132.9 bits. Shown as 8 groups of five in two lines, with the call
code's display; typed or pasted with or without spaces, dashes or line breaks. That much randomness
needs no slow key derivation. A wrong key fails AES-GCM's check: "That recovery key doesn't match". One
that opens an older version's sealed key: "That's an older recovery key. It was replaced on <date>."
Making a new recovery key (Settings > Privacy) makes a new backup key with it, so the old recovery key
opens no later version.

## Setting up

The first time DMs are opened after the update (once per account and computer), "Save your recovery
key", with Later. Copy; Save to file (the system's save dialog, opening in Documents with `Flux recovery
key.txt`; the file is readable by its owner only); then two random groups of it typed back. Only then
is anything written.
The account key is the install key if the account's key history has it, so nothing changes for anyone,
else a new key. The ring starts with it and the install key, and goes up as version 1 (`expectedVersion`
0; a 409 means another computer set the account up meanwhile, and this one becomes locked). Later is
safe: until then nothing changes but reading with every key, and Settings > Privacy offers Save recovery
key.

## A new computer, or cleared data

While locked, the conversation shows "Enter your recovery key to read your messages on this computer"
in place of the composer, with Link from another computer and I don't have my recovery key (which
offers linking or starting over). Unlocking opens the latest version, merges this computer's own keys
(its 0.6 key, keys from before) and adds the computer to the ring; a removed computer comes back with a
new device id.

## Linking a computer

From a computer already set up (O) to a new one (N), both signed in to the account. Keys are P-256, sent
as 65-byte uncompressed points in base64; the request id r is 16 random bytes in base64url.

1. N makes a temporary key eN and sends to the account's other connections `{kind: "request",
   requestId: r, commitment: base64(SHA-256("flux-dm-link-v1" 0 r 0 eN)), name, platform}`.
2. Every ready computer of the account that sees it makes a temporary key eO and answers N's connection
   with `{kind: "accept", requestId: r, publicKey: eO}`, showing "Link a new computer?". N takes the
   first answer.
3. N reveals its key to that computer: `{kind: "reveal", requestId: r, publicKey: eN}`. O refuses it
   (and says so) unless its SHA-256 matches the commitment. Only then does either show a code.
4. Both show a 10-digit code: two groups of five from SHA-256(eN || eO || r) by the call code's formula.
   The person checks they match and chooses Link on O, or Not mine (`cancel`).
5. O sends `{kind: "payload", requestId: r, sealed}`: base64(IV || AES-256-GCM(K_L, `{backupKey,
   version}` as JSON)), associated data `flux-dm-link-v1` 0 r 0 user id 0, where K_L =
   HKDF-SHA-256(ECDH(eO, eN); salt `flux-dm-link-v1`; info r || eN || eO). N joins with the backup key
   as on unlocking and sends `{kind: "done"}` to all, which closes the request on other computers. A
   request nobody finishes ends after 5 minutes.

Committing first matters: a server in the middle must fix the key it gives each side before seeing
that side's key, so it can't steer either code, and the two codes match by chance once in 10^10, with
one try per request. The messages travel as `dm_link {to?, payload}` and arrive as `dm_link {from,
payload}`. The server relays them only between connections of the same user (to the one named, or to
all the user's others), keeps nothing, and drops a payload that isn't an object or is over 64 KB.

## Computers

The ring lists each of the account's computers: its id (12 random bytes, base64url), name (its network
name), platform, call identity fingerprint ("Identity", above) and device public key. Settings > Privacy
shows them with when each last started (`PUT /users/me/dm-devices/{id}` on every start).

Removing one takes a confirmation, then a new recovery key to save, then one write: a new account key
as the current key, a new backup key sealed by the new recovery key and for the remaining computers
only, the computer out of the list and into `removedDevices`. The remaining computers take the new
backup key with their device keys, without being asked. The removed one keeps what it could read and
opens nothing written after. The people the account talks to are told its key changed.

## Starting over

For someone with no recovery key and no other computer. On a locked computer, Start over writes a new
ring over the latest version: a new account key, backup key and recovery key, plus this computer's own
keys and the people's keys it knows. Everyone else keeps reading the earlier messages. This account
reads them again when an old computer is unlocked with the new recovery key (it merges its keys in),
when an older recovery key is added in Settings > Privacy (its version's keys are merged in), or when
the other person re-shares them.

## A fresh sign-in

Starting over and removing a computer change the account's key, so they first ask Athion: "Confirm
it's you", then Continue in browser opens Athion's page (the same code flow as signing in), where the
person approves Flux. Athion can't be made to ask for the password again, so the bar is a fresh
approval in the browser where they're signed in to Athion. Flux's server polls Athion with the code
(`POST /api/auth/sso/reauth`) and, once the approving Athion account is this user's (by email, as
sign-in matches), hands the app a grant. The app sends it in `x-flux-reauth` with the backup version
that changes the key.

The server holds that line: once an account has a backup, a version whose key differs from the
current one is refused with 403 `{"reauth": true}` unless it carries a grant that is unused, less than
five minutes old, and was issued to this user's same session. A grant is used up by the change it
allowed. Grants live in the server's memory, so a restart drops them. The first backup needs none:
until then the key is 0.6's, which any of the person's installs can replace, and setting up may keep
another of their computers' 0.6 keys. If the grant ran out while the person saved the new recovery
key, the dialog asks for the approval again and then finishes by itself.

Dev builds also offer Approve locally (dev), as the login page offers Sign in locally: it calls
`POST /api/auth/test-reauth`, which exists only on servers with a `test-` or `e2e-` auth secret.

## Key changes and the safety code

The key last accepted for each person is kept in the ring, so it moves with the account. A first
sighting is kept quietly, and so is any change while the person isn't set up (in 0.6, computers and
reinstalls take turns at the key). Once a set-up person's key changes (they started over or removed a
computer), the conversation says "Alice's encryption key changed" with Compare codes and Got it, until
the new key is accepted.

The safety code is 30 digits in six groups of five, by the call code's formula over SHA-256("flux-dm-
safety-v1" 0 id1 0 key1 id2 0 key2): the two people ordered by user id, their current keys as 65-byte
points. Both see the same code; it changes when either key changes. Verify, in the conversation's
header, shows it at any time; it is there while this computer holds the account's key (ready or not
yet set up), not while it is locked or the server predates key backups.

## Re-sharing history

After someone's key changed: Compare codes, then "The codes match", which accepts the key and offers
Share earlier messages. Nothing is shared without that. Sharing seals every conversation key this
computer can derive for the other person's earlier keys (each of its keys with each of their keys but
the new one, plus keys re-shared with it) under the current conversation key: base64(IV ||
AES-256-GCM(current conversation key, `{keys: [base64 of each raw 32-byte key]}`)), associated data
`flux-dm-reshare-v1` 0 DM channel id 0 sender id 0 recipient's key id 0, sent with `POST
/dms/{id}/key-shares`. The other person's computer hears `dm_key_share` (or looks when the conversation
opens), opens the shares from that person with its candidate keys, and keeps the conversation keys in
its ring.

## Moving from 0.6

The server updates first. From then on it keeps every public key (`dm_public_keys`, seeded once with
each user's key). The first updated computer of an account claims its 0.6 identity, reads with every
key and keeps uploading its key until the account is set up; setup adopts that key when the key history
has it, so nothing changes for anyone. The account's other computers find the backup, are locked, and
merge their 0.6 keys in when unlocked. Nothing stored is rewritten or deleted.

With 0.6 apps still in use:

- A 0.6 computer of a set-up account: its `PUT /users/me/public-key` goes into the history but is
  answered 409 (0.6 only logs it), so computers no longer take turns at the account's key. What it sends
  stays readable (its key is in the history); it can't read messages sealed with the account key until
  it updates.
- A 0.6 contact reads and is read as before: it uses the current key, which setup keeps.
- DMs from 0.6 apps are never refused.
- A 0.6 contact may lose older history if setup ran on a computer other than the one that started last,
  as with any reinstall in 0.6.

## Server

Tables, none of which Flux deletes from: `dm_public_keys(user_id, public_key, first_seen, last_seen)`,
`dm_key_backups(user_id, version, public_key, sealed_key, device_keys, data, created_at)`,
`dm_devices(user_id, id, created_at, last_seen)` and `dm_key_shares(id, dm_channel_id, sender_id,
recipient_id, data, created_at)`.

| Route | Answer |
| --- | --- |
| `PUT /api/users/me/public-key {publicKey}` | 0.6's upload. Recorded; replaces the current key unless the account has a backup (then 409). |
| `GET /api/users/{id}/public-key` | `{publicKey}`, the current key only (0.6). |
| `GET /api/users/{id}/public-keys` | `{current, setUp, keys: [{publicKey, firstSeen, lastSeen}]}`, most recently seen first. |
| `GET /api/users/me/dm-key-backup[?version=n]` | `{backup}`: `{version, publicKey, sealedKey, deviceKeys, data, createdAt}`, or null before the first; 404 for a version that doesn't exist. The caller's own only. |
| `GET /api/users/me/dm-key-backups` | `{versions: [{version, sealedKey, createdAt}]}`, newest first. |
| `PUT /api/users/me/dm-key-backup {expectedVersion, publicKey, sealedKey, deviceKeys, data, pastPublicKeys}` | `{version}`, or 409 `{error, version}` with the latest. Keys up to 1 KB, data up to 1 MB, up to 64 computers and 256 past keys; device ids base64url, up to 64 characters. Once set up, a new `publicKey` needs a grant in `x-flux-reauth`, else 403 `{error, reauth: true}`. |
| `POST /api/auth/sso/reauth {code}` | Athion's `{status}` until the person approves; then `{status: "complete", grant}` if the approving Athion account is the caller's, else 403. |
| `POST /api/auth/test-reauth` | `{status: "complete", grant}` without Athion; test deployments only (404 otherwise). |
| `GET /api/users/me/dm-devices`, `PUT` and `DELETE .../{id}` | When each computer last started. |
| `POST /api/dms/{id}/key-shares {data}`, `GET` | The DM's two people only; `GET` gives the shares made for the caller, oldest first. |

| Event | To |
| --- | --- |
| `dm_key_changed {userId}` | Everyone with a DM with the user, when their current key changes (a 0.6 upload or a backup) and on their first backup. |
| `dm_key_backup_changed {version}` | All the user's own connections. |
| `dm_key_share {dmChannelId}` | The other person in the DM. |
| `dm_link {from, payload}` | Relayed from `dm_link {to?, payload}` between one user's connections ("Linking a computer"). |
