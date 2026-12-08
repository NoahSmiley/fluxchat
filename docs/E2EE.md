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
the public keys each person has had, and each account's key ring sealed with a backup key that only
the account's computers and its recovery key open. The code is `src/lib/dm-keys/` (with the message
format in `src/lib/crypto.ts` and the store in `src/stores/crypto.ts`) and
`crates/server/src/routes/keys.rs`.

## What it protects, and what it doesn't

- Protected: what DMs say, from the server and from anyone with its database or its traffic.
- Not protected: who writes to whom, when and how much. The server stores and delivers the messages.
  It can't make one person's message look like the other's, nor show a message twice (v2, "Messages").
- No forward secrecy: the same two keys and conversation always give the same conversation key. Whoever
  later gets a private key, or a recovery key with the server's data, reads everything that key opened.
  An older recovery key opens the backup versions it sealed, and the keys in them.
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
  until the recovery key brings it up to date.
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
- **Backup key.** 32 random bytes, AES-256-GCM. Each computer keeps it; the backup holds it sealed by the
  recovery key and for each computer.
- **Recovery key.** 40 random digits, never stored by Flux ("Recovery key").
- **Device keys.** Per computer and account: an ECDH P-256 key that receives the backup key when that
  changes, and an ECDSA P-256 key that signs the versions it writes. Their private halves are CryptoKeys
  made so they can't be exported (a JWK kept by an earlier build is turned into one on start); their
  public halves are in the ring's computer list.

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
mine back, else to the recovery key), and a computer is in the account only once a version lists it:
one whose joining write never reached the server asks for the recovery key again, as a new one does,
keeping its keys meanwhile. Not from an
old app (0.6), and not from a fresh sign-in on a removed computer, which still holds the account key of
before the removal and would otherwise send what its contacts read as the account's. Removing a
computer signs out its sessions, but a browser still signed in to Athion signs in to Flux again with
one click; the removal dialog says to sign out of Athion there too. And a computer doesn't show a
message sealed with one of its account's keys dated after a version replaced that key (it records when
each was replaced, by the server's clock, which dates messages too: from the versions it saw, the
version it wrote, or the version that removed it; a key already replaced in the version it joins
from, no later than that version's date): "[sealed with a key that was replaced before it was sent,
so it isn't shown]": a v2 message, or a v1 message from someone set up or from this account. A 0.6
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
  computer). It reads what its own keys open, doesn't send, and asks for the recovery key or linking.

## The key backup

One row per version in `dm_key_backups`, from 1. The server keeps the newest eight, and the newest
version of up to eight older sealed keys (what older recovery keys open). With `|` for concatenation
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
  this computer trusts. An ordinary write keeps the backup key that opened it, so the recovery key and
  every computer go on opening it; a new recovery key, removing a computer and starting over make a new
  one. Sign it, seal it as the next version and `PUT` it with `expectedVersion` the latest. A 409 means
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
  there all the same, and goes back with its next write. Nor is the version a recovery key or link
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
  with. (For a computer joining, a new recovery key replaces the version its key opened too.)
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
one can link a computer of the thief's, which then writes itself in: "Computers"). On a computer's
first look at the account (a computer that has taken in no computer but itself, unlocking or
linking), it takes the computers the version it opened seals the backup key for. A computer already
in the account that unlocks again (as after starting over elsewhere) takes in only computers that
wrote themselves in, in that version or in one the server keeps (each computer's newest is kept),
so entering the recovery key can't bring in a computer a version planted. The tampering alert
doesn't offer the recovery key, which can't mend what it is about; Settings > Privacy does, for an
account that started over elsewhere ("Started over on another computer?"). Any other computer a version lists is left out, as is any version that changes a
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
it (offering the recovery key, for an account that started over elsewhere; Settings > Privacy offers it
after that too, until the next start shows the alert again), and writes the account's
own version over it, so the recovery key and the other computers keep working. It doesn't write when
versions between are gone (the server keeps eight): a change it missed can't be told from a forgery, so
it keeps its keys and says so. A version older than the newest trusted here is never taken: an old one
could undo a removal. A computer joining, by recovery key or linking, starts from the version its key
opens and walks the same way. Each version's number must be the one asked for: one the server answers
under another number counts as missing.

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
or comes back by its recovery key; and a removal isn't refused for it. And a version leaves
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
  version), or one the copy seals for it; with neither, it says to enter the recovery key instead.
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
  changed in a way it couldn't check: its recovery key brings it in. Unlocking never takes a computer
  back to an account key it saw replaced: that is a server gone back, which Put mine back mends. So is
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
computer, under the removal's new account key, backup key and recovery key, in its one approved
write, sealed as an approved put-back is (for the computers the server's copy seals that it has
taken in). A server with no backup at all takes only a setup approval: another computer's Put mine
back comes first.

Taking a version, a computer always keeps every key of the ring it had, so no put-back version costs
another computer a key. A person whose contact's server went back isn't asked to take an older key of
theirs back: an older key named again isn't a change, and what they send is sealed to the key they
accepted.

## Recovery key

40 decimal digits, each from a random byte below 250 (bytes 250 to 255 are drawn again), so all digits
are equally likely: log2(10^40) = 132.9 bits. Shown as 8 groups of five in two lines, with the call
code's display; typed or pasted with or without spaces, dashes or line breaks. That much randomness
needs no slow key derivation. A wrong key fails AES-GCM's check: "That recovery key doesn't match".
Unlocking starts from the newest version the key opens; if a computer of that version's ring has since
written a version it can't open, or the account's key has changed in ways it can't check, it is "an
older recovery key", replaced on that date. Making a new recovery key (Settings > Privacy) makes a new
backup key with it, so the old recovery key opens no later version.

## Setting up

The first time DMs are opened after the update (once per account and computer), "Save your recovery
key", with Later. Copy; Save to file (the system's save dialog, opening in Documents with `Flux recovery
key.txt`; the file is written there, readable by its owner only, once the change is done and never
before, so it can't hold a key that never became valid, nor replace the old key's file too early);
then two random groups of it typed back. Only then is anything written.
The account key is the install key if the account's key history has it, so nothing changes for anyone,
else a new key. The ring starts with it and the install key, and goes up as version 1 (`expectedVersion`
0; a 409 means another computer set the account up meanwhile, and this one becomes locked). Later is
safe: until then nothing changes but reading with every key, and Settings > Privacy offers Save recovery
key.

## A new computer, or cleared data

While locked, the conversation shows "Enter your recovery key to read your messages on this computer"
in place of the composer, with Link from another computer and I don't have my recovery key (which
offers linking or starting over). Unlocking joins from the newest version the key opens: it merges this
computer's own keys (its 0.6 key, keys from before) and adds the computer to the ring; a removed
computer comes back with a new device id.

## Linking a computer

From a computer already set up (O) to a new one (N), both signed in to the account. The person starts
it on both: Add a computer in Settings > Privacy on O, which answers one request for the next five
minutes and none at any other time, and Link from another computer on N. Keys are P-256, sent as
65-byte uncompressed points in base64; the request id r is 16 random bytes in base64url.

1. N makes a temporary key eN and sends to the account's other connections `{kind: "request",
   requestId: r, commitment: base64(SHA-256("flux-dm-link-v1" 0 r 0 eN))}`. Nothing about the computer
   travels in the clear: its name goes into the ring, sealed, when it joins.
2. O, while Add a computer is open, makes a temporary key eO and answers N's connection with `{kind:
   "accept", requestId: r, publicKey: eO}`.
3. N reveals its key to O: `{kind: "reveal", requestId: r, publicKey: eN}`. O refuses it (and says so)
   unless its SHA-256 matches the commitment.
4. N shows a 10-digit code: two groups of five from SHA-256(eN || eO || r) by the call code's formula.
   The person types it on O, which works out its own from the keys it saw and goes on only if they are
   the same. Three wrong codes end the request (`cancel` to N).
5. O sends `{kind: "payload", requestId: r, sealed}`: base64(IV || AES-256-GCM(K_L, `{backupKey,
   version}` as JSON)), associated data `flux-dm-link-v1` 0 r 0 user id 0, where K_L =
   HKDF-SHA-256(ECDH(eO, eN); salt `flux-dm-link-v1`; info r || eN || eO). It then shows a second
   10-digit code, from SHA-256(`flux-dm-link-confirm-v1` 0 eN || eO || r) by the same formula.
6. N holds the payload and asks for the code O shows. Only once the person types it on N, and it is
   the one N works out from the keys it saw, does N take the payload: it refuses it if the server's
   latest version is older than `version`, joins from that version as on unlocking, and sends `{kind:
   "done"}` to all. Three wrong codes end the request (`cancel` to O). A request nobody finishes ends
   after 5 minutes.

Committing first matters: a server in the middle must fix the key it gives each side before seeing
that side's key, so it can't steer either code, and a typed code matches by chance once in 10^10.
Typing the codes, rather than comparing them, means one click on a request nobody asked for can't
hand the backup key over. The second code is what N checks: a server can answer N's request itself,
as if it were one of the person's computers, and hand N a backup key and a backup of its own, but it
can't show a code on the person's other computer, so N never takes them. Each computer takes the
other's word only through the person. The messages travel as `dm_link {to?, payload}` and arrive as `dm_link {from,
payload}`, and are checked for shape before anything reads them (known kinds, ids, base64 fields of
plausible length). The server relays them only between connections of the same user (to the one named,
or to all the user's others), keeps nothing, and drops a payload that isn't an object or is over 64 KB.

## Computers

The ring lists each of the account's computers: its id (12 random bytes, base64url), name (its network
name), platform, call identity fingerprint ("Identity", above), device key and signing key. Settings >
Privacy shows them with when each last started (`PUT /users/me/dm-devices/{id}` on every start, which
also makes the session that computer's: a session is one computer, and another id is refused).

Removing one takes a confirmation, a fresh sign-in, then a new recovery key to save, then one write: a
new account key as the current key, a new backup key sealed by the new recovery key and for the
remaining computers only, the computer out of the list and into `removedDevices`. The version names it
in `removeDevices`: the server signs its sessions out, closes their connections and refuses its id from
then on (410). The remaining computers take the new backup key with their device keys, without being
asked. The removed one keeps what it could read and opens nothing written after. The people the account
talks to are told its key changed, and send it nothing until they accept the new one.

A stolen computer, before it is removed, can link a computer of the thief's (it shows the codes on
both ends itself), which joins by writing itself in like any other. The account's other computers
announce every computer that joins ("A computer was added to your account"), and keep saying so,
across restarts, until the person dismisses it; the tampering and couldn't-check alerts stay the same
way. Removing a computer then names, on the computer that removed it, the computers still in the
account that joined while it was in (as that computer took them in; for computers it took in at
once, on its first look, by when each entry says it was added), until the person dismisses it: "While
Stolen laptop was in your account, this computer joined: ... remove it too in Settings, Privacy." A
linked computer isn't removed with the one it was linked from: the person removes it too.

## Starting over

For someone with no recovery key and no other computer. On a locked computer (or one that can't open
the server's copy with any backup key it holds), after a fresh sign-in,
Start over writes a new ring over the latest version: a new account key, backup key and recovery key,
plus this computer's own keys and the people's keys it knows. The version carries `signOutOthers`: the
server signs out every other session of the account, the lost computers' and those of old apps that
never joined its keys (0.6 installs) alike, and closes their connections. Each has to sign in again.
Everyone else keeps reading the earlier messages. This account reads them again when an old computer,
signed in again, is unlocked with the new recovery key (it merges its keys in), when an older recovery
key is added in Settings > Privacy (its version's keys are merged in), or when the other person
re-shares them. An old computer that wasn't locked keeps its keys and says it couldn't check the
change; the new recovery key brings it in, entered from that alert or, any time, from Settings >
Privacy. A computer that was removed comes back under a new id (the server refuses the old one), and
keeps its old id among the removals it knows, so the ring it starts over with carries that removal as
every other computer's does (none takes it for tampered with). Under its new id it is no member of the
ring it trusts: a version it finds sealed for its old id only is its removal, not its being left out,
even when it learns of the removal while walking to it.

## A fresh sign-in

Starting over and removing a computer change the account's key, so they first ask Athion: "Confirm
it's you". The app makes the new account key first, then names the change to Flux's server
(`POST /api/auth/sso/reauth/start {action, deviceId?, keyId}`: start over, or remove that computer,
to the key with that id), which starts an Athion approval for it. Only Flux's own server can: it
asks with its app secret (`ATHION_APP_SECRET`, which Athion knows as `IDE_APP_SECRET_FLUX`) and names
the change by its id on Athion's fixed list for Flux (`setup`, `start-over`, `remove`). Athion's page
words it from that list and says it is Flux whatever the page's address says ("Flux wants to confirm
it's you to remove a computer"), so nobody else can have Athion ask for the person's password in
Flux's name. Continue in browser opens that page, where the person enters their Athion password, even
when the browser is signed in to Athion; one click isn't enough. The app builds the page's address
itself, `https://www.athion.me/auth/ide-login?code=<64 hex digits>&app=flux` (`VITE_ATHION_URL` for
another Athion), and opens nothing for a code of another shape; it never opens the `loginUrl` the
server answers with (kept for 0.6 apps), so a compromised server can't send the person, just told
that Athion asks for their password, to a page of its own. Signing in opens the same page. Flux's server polls Athion with the
code and its secret (`POST /api/auth/sso/reauth`; Athion answers about a re-auth code to its own app
only) and, only if Athion says the password was entered for it (`reauthenticated`) and the Athion
account is this user's (by email, as sign-in matches), hands the app a grant for that change. A code
that confirms a change never signs in: sign-in (`POST /api/auth/sso/poll`) refuses one this server
started, or one Athion says is a re-auth code (403). Without the secret nothing can be approved (503);
an Athion that doesn't take it, or can't ask for the password, can't confirm anything (502). The app
sends the grant in `x-flux-reauth` with the version.

The server holds that line: once an account has a backup, a version whose key differs from the
current one is refused with 403 `{"reauth": true}` unless it carries a grant that is unused, less than
five minutes old, was issued to this user's same session, and names exactly that change: a removal
of the one computer the version removes, or a start over (which signs out the other sessions), to the
version's key. A grant is checked and used up in one step, by the change it allowed. Grants live in the server's memory, so a restart drops them. Setting up needs one too: it sets for good
the key the person's contacts warn about from then on, so a stolen session mustn't choose it. Its
approval names the key setting up will use, chosen before it: this computer's 0.6 key when the
account has used it (nothing changes for anyone), else a new one. If the grant ran out while the person saved the new recovery
key, the dialog asks for the approval again and then finishes by itself.

Dev builds also offer Approve locally (dev), as the login page offers Sign in locally: it calls
`POST /api/auth/test-reauth`, which exists only on servers with a `test-` or `e2e-` auth secret.

Someone who joined with a setup code (docs/ARCHITECTURE.md, "Authentication") has no Athion
password until they choose one. Setting up takes the code's pass instead of Athion's page:
`POST /api/auth/setup-code/approve {action: "setup", keyId, pass}` gives the same grant, if the pass
is the one the code kept for this session (the server has only its SHA-256), it is under 30 days
old, and the account has no backup yet. It approves nothing else. The setup dialog asks for it by
itself, so the person goes straight to their recovery key; if the server doesn't take it, the dialog
says so and asks the usual way, opening nothing until the person does. For removing a computer and
starting over, the app opens Athion's page with the password token in the address's fragment
(`#first=<token>`), which the browser sends to no server. The page asks them to choose a password,
sets it with the token (once, and only while the account has none, which also signs the browser in
to Athion) and confirms through the same password check as anyone's. A stolen session token can do
neither: the pass and the token live only on the computer that typed the code. A Flux server already
compromised when the code is typed could keep their hashes for itself, and choose that member's
first key or password; once they have a password, or that moment has passed, it can't.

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
| `PUT /api/users/me/dm-key-backup {expectedVersion, publicKey, sealedKey, deviceKeys, data, pastPublicKeys, writer, signature, writeVerifier, writeProof?, removeDevices?, signOutOthers?}` | Once set up, only from the session of the computer named `writer` and with the write key of the latest version's backup key (`writeProof`), unless an approved key change (403 otherwise); no seal for a removed computer, a new seal only for the writer, and none the latest had left out unless an approved key change (400); 30 versions taken a minute per person, approved key changes aside, and 20 refused a minute per session, then 429 for the rest of the minute unless the session holds a live approval. `{version}`, or 409 `{error, version}` with the latest. Keys up to 1 KB and points on P-256, data up to 1 MB, up to 64 computers and 256 past keys; device ids base64url, up to 64 characters; signatures up to 256 characters. The first version, and once set up a new `publicKey`, need a grant in `x-flux-reauth` for that change, else 403 `{error, reauth: true}`; `removeDevices` and `signOutOthers` only with one (else 400). `signOutOthers` signs out every session of the user but the caller's. |
| `POST /api/auth/sso/reauth/start {action, deviceId?, keyId}` | `{code, expiresAt, loginUrl}` (the app opens Athion's page for the code, not `loginUrl`) for an Athion approval of that change (`setup`, `start-over`, or `remove` naming the computer; the new key's id), asked for with the server's app secret; 503 without one, 502 if Athion doesn't take it or can't ask for the password; at most 6 a minute per computer (a session that said which computer it is, sealed in the backup or not yet), 6 per session that never said and 6 for all of those together, and 30 per user, except that a computer's first 2 a minute never wait on that (429). |
| `POST /api/auth/sso/reauth {code}` | Athion's `{status}` until the person approves; then `{status: "complete", grant}` if the approving Athion account is the caller's, else 403. |
| `POST /api/auth/test-reauth {action, deviceId?, keyId}` | `{status: "complete", grant}` for that change without Athion; test deployments only (404 otherwise). |
| `POST /api/auth/setup-code/approve {action: "setup", keyId, pass}` | `{status: "complete", grant}` for setting up, from a setup code's pass: only the session the code started, under 30 days, and before the account has a backup (403 for another pass or session, 409 once set up, which deletes the pass, 400 for any other change; 10 a minute per session). |
| `PUT /api/users/me/dm-devices/{id}` | This computer started; the session becomes its. 409 if the session is another computer's, 410 if this one was removed. |
| `GET /api/users/me/dm-devices` | When each computer last started. |
| `POST /api/dms/{id}/key-shares {data}`, `GET` | The DM's two people only; once the sender's account set up, `POST` only from one of its computers the latest version seals (403 else), as for sending; `GET` gives the shares kept for the caller, oldest first. |

| Event | To |
| --- | --- |
| `dm_key_changed {userId}` | Everyone with a DM with the user, when their current key changes (a 0.6 upload or a backup) and on their first backup. |
| `dm_key_backup_changed {version}` | All the user's own connections. |
| `dm_key_share {dmChannelId}` | The other person in the DM. |
| `dm_link {from, payload}` | Relayed from `dm_link {to?, payload}` between one user's connections ("Linking a computer"). |
