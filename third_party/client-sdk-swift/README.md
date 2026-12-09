# client-sdk-swift

> Vendored copy of LiveKit's Swift SDK 2.20.1 (github.com/livekit/client-sdk-swift, tag 2.20.1,
> commit 1f69f1d7; Apache-2.0, see LICENSE and NOTICE), modified for Flux. The iPhone app builds
> against it (`ios/project.yml`). Only the library is kept: the tests, docs, benchmarks and the
> test- and docs-only packages are left out of `Package.swift`; the binary WebRTC and FFI
> dependencies are upstream's, pinned exactly as upstream pins them. Every edit is marked `Flux:`.
>
> A new release is merged in by hand, the patches carried over, and checked with
> `ios/scripts/voicetest.sh`, which fails if any of them goes missing.

## Patches

Flux's calls are end-to-end encrypted (docs/E2EE.md). Upstream trusts the server in four places
where Flux can't: whether a track is encrypted is the server's word (its `TrackInfo`), the
encryptor and decryptors attach a moment after media can flow, and libwebrtc plays every audio
stream it receives, including ones the SDK never maps to a participant, and frames that carry the
server's trailer skip decryption. So:

1. **Every remote audio track starts silent** (`Core/Transport.swift`, `peerConnection(_:didAdd:
   streams:)`). Its source volume is set to 0 on the signaling thread as the receiver appears,
   before a frame plays. The SDK never changes it again; the app raises it with
   `RemoteAudioTrack.volume` once the track has decrypted with the call's keys and its sender is in
   the call (`ios/Flux/Call/VoiceRoom.swift`). A stream the SDK can't map to a participant stays at
   0 for good, and frames that arrive before the decryptor is attached are never heard.
2. **A decryptor on every remote track** (`E2EE/E2EEManager.swift`, `addRtpReceiver`), whenever the
   room encrypts, whatever the server says of the track. Frames sent in clear on a track the
   server marks unencrypted fail to decrypt and are dropped.
3. **An encryptor on every local track** (`addRtpSender`), the same way: a server that answers
   "unencrypted" to a publish (or to the republish after a full reconnect) doesn't get the
   microphone in clear.
4. **The encryptor goes on the sender as it is made** (`Participant/LocalParticipant.swift`, the
   publish's `negotiateFunc`; `E2EEManager.adoptEarly`), before negotiation, instead of after the
   publication exists. It sends with the key provider's current index, which has no key until the
   call's first one is in, so nothing goes out before then: libwebrtc drops a frame it has no key
   for. If the encryptor can't be made, the publish fails and the sender's track is taken off.
5. **An encryptor's state from before its install is reported at the install**
   (`E2EEManager.install`, `unreported`). libwebrtc reports only changes, and an early encryptor
   that encrypts at once (the republish after a full reconnect, with the key already in) changes
   before its publication exists; upstream drops that report, and the app, which opens the
   microphone only once the current publication's encryptor has reported, would stay silent.
6. **No "server-injected frames"** (`Core/Room+SignalClientDelegate.swift`): the join's
   `sifTrailer` is never handed to the key provider. libwebrtc's decryptor forwards a frame that
   ends with the trailer (or the provider's "uncrypted magic bytes", which the app sets empty)
   without decrypting it, and the server picks the trailer: it could put cleartext on a member's
   track, which the app plays once that track has decrypted.
7. **A way into the microphone's own path** (`Audio/MixerEngineObserver.swift`,
   `capture(micAudio:)`), the twin of upstream's `capture(appAudio:)`: the voice test's calls run
   without an audio device, and their tone goes in where a device microphone would, through
   `micVolume`, the gate the app holds the microphone with.
8. **A subscription asked for again** (`TrackPublications/RemoteTrackPublication.swift`,
   `set(subscribed:)`): after a full reconnect a remote publication still prefers the subscription
   it had but has no track, and upstream's `set(subscribed: true)` sends nothing then, so with
   `autoSubscribe` off nobody was heard again until the call was rejoined. Asked while it has no
   track, it now sends the request.

Whatever the SDK does, the app also holds the microphone silent at its source until the current
publication is known to be encrypted, and plays a remote track only once it has decrypted
(`VoiceRoom.swift`).

What follows from libwebrtc's frame cryptor and isn't patched: it has no replay window, so a frame
recorded from the call can be sent again within the same key (docs/E2EE.md, "What it protects").

---

Upstream's README: https://github.com/livekit/client-sdk-swift/blob/2.20.1/README.md
