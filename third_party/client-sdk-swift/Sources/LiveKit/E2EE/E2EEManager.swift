/*
 * Copyright 2026 LiveKit
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

internal import LiveKitWebRTC
import Combine
import Foundation

@objcMembers
public class E2EEManager: NSObject, @unchecked Sendable, ObservableObject, Loggable {
    // Private delegate adapter to hide RTCFrameCryptorDelegate symbol
    private class DelegateAdapter: NSObject, LKRTCFrameCryptorDelegate {
        weak var target: E2EEManager?

        init(target: E2EEManager? = nil) {
            self.target = target
        }

        func frameCryptor(_ frameCryptor: LKRTCFrameCryptor,
                          didStateChangeWithParticipantId participantId: String,
                          with stateChanged: LKRTCFrameCryptorState)
        {
            // Redirect
            target?.frameCryptor(frameCryptor, didStateChangeWithParticipantId: participantId, with: stateChanged)
        }
    }

    // MARK: - Public

    public let e2eeOptions: E2EEOptions?
    public let options: EncryptionOptions?

    public var keyProvider: BaseKeyProvider {
        options?.keyProvider ?? e2eeOptions?.keyProvider ?? BaseKeyProvider()
    }

    public var frameEncryptionType: EncryptionType {
        options?.encryptionType ?? e2eeOptions?.encryptionType ?? .none
    }

    public var isDataChannelEncryptionEnabled: Bool {
        _state.enabled && options != nil
    }

    /// Whether data-track frames should be encrypted: the runtime flag plus a configured
    /// encryption type, honoring either options style (unlike the data-channel gate, which
    /// requires the newer ``EncryptionOptions``).
    var isDataTrackEncryptionEnabled: Bool {
        _state.enabled && frameEncryptionType != .none
    }

    public var dataChannelEncryptionType: EncryptionType {
        guard isDataChannelEncryptionEnabled else { return .none }
        return options?.encryptionType ?? .none
    }

    // MARK: - Private

    // Reference to Room
    private weak var _room: Room?

    private lazy var delegateAdapter: DelegateAdapter = .init(target: self)

    private var _state = StateSync(State())

    private struct State: Equatable {
        var enabled: Bool = true
        var frameCryptors = [CryptorKey: LKRTCFrameCryptor]()
        var trackPublications = [LKRTCFrameCryptor: TrackPublication]()
        var dataCryptor: LKRTCDataPacketCryptor?
        var keyIndexGeneration: UInt64 = 0
        /// Flux: encryptors made with their sender, before its publication exists, by sender.
        var earlySenderCryptors = [ObjectIdentifier: LKRTCFrameCryptor]()
        /// Flux: the last state of a cryptor that changed before its publication was installed.
        /// libwebrtc reports only changes, so it is reported at the install instead of being lost.
        var unreported = [LKRTCFrameCryptor: LKRTCFrameCryptorState]()
    }

    typealias CryptorKey = [Participant.Identity: Track.Sid]

    /// Building a frame cryptor has to hop to the RTC executor, so an attach cannot complete
    /// synchronously inside a room delegate callback. Requests are queued here instead and applied
    /// one at a time in the order they arrived, which is what keeps a detach from overtaking the
    /// attach it belongs to.
    private enum Request: Sendable {
        case attach(LocalTrackPublication, Participant.Identity)
        case attachRemote(RemoteTrackPublication, Participant.Identity)
        case detach(CryptorKey)
    }

    private let requestContinuation: AsyncStream<Request>.Continuation
    private var requestLoop: AnyTaskCancellable?

    public init(e2eeOptions: E2EEOptions) {
        self.e2eeOptions = e2eeOptions
        options = nil
        let (requests, continuation) = AsyncStream.makeStream(of: Request.self)
        requestContinuation = continuation
        super.init()
        observe(requests: requests)
        observeKeyIndex()
    }

    public init(options: EncryptionOptions) {
        e2eeOptions = nil
        self.options = options
        let (requests, continuation) = AsyncStream.makeStream(of: Request.self)
        requestContinuation = continuation
        super.init()
        observe(requests: requests)
        observeKeyIndex()
    }

    deinit {
        keyProvider.removeKeyIndexObserver(self)
    }

    private func observe(requests: AsyncStream<Request>) {
        requestLoop = requests.subscribe(self) { manager, request in
            await manager.apply(request)
        }
    }

    private func observeKeyIndex() {
        keyProvider.addKeyIndexObserver(self) { [weak self] index, generation in
            self?.setSenderKeyIndex(index, generation: generation)
        }
    }

    /// Re-stamps every local sender with a provider key-index change, unless one at least as new
    /// has been applied already: the provider notifies outside its lock, so two concurrent
    /// rotations can arrive here in the wrong order.
    func setSenderKeyIndex(_ index: Int32, generation: UInt64) {
        _state.mutate { Self.apply(index, generation: generation, to: &$0) }
    }

    private static func apply(_ index: Int32, generation: UInt64, to state: inout State) {
        guard generation > state.keyIndexGeneration else { return }
        state.keyIndexGeneration = generation
        for (frameCryptor, publication) in state.trackPublications where publication is LocalTrackPublication {
            frameCryptor.keyIndex = index
        }
    }

    func install(frameCryptor: LKRTCFrameCryptor, for publication: TrackPublication, participantIdentity: Participant.Identity) {
        frameCryptor.delegate = delegateAdapter
        _state.mutate {
            $0.frameCryptors[[participantIdentity: publication.sid]] = frameCryptor
            $0.trackPublications[frameCryptor] = publication
            frameCryptor.enabled = $0.enabled
            if publication is LocalTrackPublication {
                let current = keyProvider.currentKeyIndexWithGeneration()
                frameCryptor.keyIndex = current.index
                Self.apply(current.index, generation: current.generation, to: &$0)
            }
        }
        // Flux: a change from before the install (an early encryptor that encrypted straight away,
        // as after a full reconnect's republish) is reported now.
        if let state = _state.mutate({ $0.unreported.removeValue(forKey: frameCryptor) }), let room = _room {
            room.delegates.notify { delegate in
                delegate.room?(room, trackPublication: publication, didUpdateE2EEState: state.toLKType())
            }
        }
    }

    private func apply(_ request: Request) async {
        switch request {
        case let .attach(publication, participantIdentity):
            await addRtpSender(publication: publication, participantIdentity: participantIdentity)
        case let .attachRemote(publication, participantIdentity):
            await addRtpReceiver(publication: publication, participantIdentity: participantIdentity)
        case let .detach(key):
            detachCryptor(key)
        }
    }

    private func detachCryptor(_ key: CryptorKey) {
        _state.mutate {
            guard let frameCryptor = $0.frameCryptors.removeValue(forKey: key) else { return }
            frameCryptor.delegate = nil
            frameCryptor.enabled = false
            $0.trackPublications.removeValue(forKey: frameCryptor)
        }
    }

    public func setup(room: Room) {
        if _room != room { cleanUp() }
        _room = room

        room.add(delegate: self)

        let localPublications = room.localParticipant.trackPublications.values.compactMap { $0 as? LocalTrackPublication }

        for publication in localPublications {
            if let participantIdentity = room.localParticipant.identity {
                requestContinuation.yield(.attach(publication, participantIdentity))
            }
        }

        for remoteParticipant in room.remoteParticipants.values {
            let remotePublications = remoteParticipant.trackPublications.values.compactMap { $0 as? RemoteTrackPublication }

            for publication in remotePublications {
                if let participantIdentity = remoteParticipant.identity {
                    requestContinuation.yield(.attachRemote(publication, participantIdentity))
                }
            }
        }

        addDataChannelCryptor()
    }

    public func enableE2EE(enabled: Bool) {
        _state.mutate {
            $0.enabled = enabled
            for (_, frameCryptor) in $0.frameCryptors {
                frameCryptor.enabled = enabled
            }
        }
    }

    /// Flux: an encryptor made as its sender was (LocalParticipant's publish), so nothing the sender
    /// sends goes out before it has one. It is installed for the publication when that exists.
    func adoptEarly(senderCryptor frameCryptor: LKRTCFrameCryptor, for sender: LKRTCRtpSender) {
        frameCryptor.delegate = delegateAdapter
        _state.mutate {
            frameCryptor.enabled = $0.enabled
            frameCryptor.keyIndex = keyProvider.getCurrentKeyIndex()
            $0.earlySenderCryptors[ObjectIdentifier(sender)] = frameCryptor
        }
    }

    func addRtpSender(publication: LocalTrackPublication, participantIdentity: Participant.Identity) async {
        // Flux: an encryptor whenever this room encrypts, whatever the server's TrackInfo says of
        // the track: a server that answers "unencrypted" doesn't get the microphone in clear.
        guard frameEncryptionType != .none else {
            log("encryptionType is .none, skipping creating frame cryptor...", .warning)
            return
        }

        guard let sender = publication.track?._state.rtpSender else {
            log("sender is nil, skipping creating frame cryptor...", .warning)
            return
        }

        // The raw sender is `@RTC`-confined and `LKRTCFrameCryptor` is not `Sendable`, so build
        // and install it entirely on the RTC executor.
        await RTC.run {
            // Flux: the one made with the sender, if there is one.
            let early = _state.mutate { $0.earlySenderCryptors.removeValue(forKey: ObjectIdentifier(sender.raw)) }
            guard let frameCryptor = early ?? LKRTCFrameCryptor(factory: RTC.peerConnectionFactory,
                                                                rtpSender: sender.raw,
                                                                participantId: participantIdentity.stringValue,
                                                                algorithm: .aesGcm,
                                                                keyProvider: keyProvider.rtcKeyProvider)
            else {
                log("frameCryptor is nil, skipping creating frame cryptor...", .warning)
                return
            }

            install(frameCryptor: frameCryptor, for: publication, participantIdentity: participantIdentity)
        }
    }

    func addRtpReceiver(publication: RemoteTrackPublication, participantIdentity: Participant.Identity) async {
        // Flux: a decryptor on every remote track whenever this room encrypts, whatever the
        // server says of it: frames a track marked "unencrypted" carries in clear fail to decrypt
        // and are dropped, never played.
        guard frameEncryptionType != .none else {
            log("encryptionType is .none, skipping creating frame cryptor...", .warning)
            return
        }

        guard let receiver = publication.track?._state.rtpReceiver else {
            log("receiver is nil, skipping creating frame cryptor...", .warning)
            return
        }

        // The raw receiver is `@RTC`-confined and `LKRTCFrameCryptor` is not `Sendable`, so build
        // and install it entirely on the RTC executor.
        await RTC.run {
            guard let frameCryptor = LKRTCFrameCryptor(factory: RTC.peerConnectionFactory,
                                                       rtpReceiver: receiver.raw,
                                                       participantId: participantIdentity.stringValue,
                                                       algorithm: .aesGcm,
                                                       keyProvider: keyProvider.rtcKeyProvider)
            else {
                log("frameCryptor is nil, skipping creating frame cryptor...", .warning)
                return
            }

            install(frameCryptor: frameCryptor, for: publication, participantIdentity: participantIdentity)
        }
    }

    func addDataChannelCryptor() {
        _state.mutate {
            $0.dataCryptor = LKRTCDataPacketCryptor(algorithm: .aesGcm, keyProvider: keyProvider.rtcKeyProvider)
        }
    }

    public func cleanUp() {
        cleanUp(isFullReconnect: false)
    }

    func cleanUp(isFullReconnect: Bool) {
        _state.mutate {
            for (_, frameCryptor) in $0.frameCryptors {
                frameCryptor.delegate = nil
            }
            $0.frameCryptors.removeAll()
            $0.trackPublications.removeAll()
            $0.earlySenderCryptors.removeAll()
            $0.unreported.removeAll()
            // The data cryptor is key-provider-scoped (not bound to a transport), and its users —
            // encrypted data payloads and the data-track subsystem — survive a full reconnect, so
            // keep it: nothing re-runs setup() until the next explicit connect.
            if !isFullReconnect {
                $0.dataCryptor = nil
            }
        }
    }
}

// MARK: - Frame encryption

extension E2EEManager {
    func frameCryptor(_ frameCryptor: LKRTCFrameCryptor, didStateChangeWithParticipantId participantId: String, with state: LKRTCFrameCryptorState) {
        guard let room = _room else {
            log("room is nil", .warning)
            return
        }

        guard let publication = _state.read({ $0.trackPublications[frameCryptor] }) else {
            // Flux: kept for the install (see `unreported`).
            _state.mutate { $0.unreported[frameCryptor] = state }
            log("publication is nil", .warning)
            return
        }

        log("frameCryptor didStateChangeWithParticipantId \(participantId) with state \(state.rawValue)")

        room.delegates.notify { delegate in
            delegate.room?(room, trackPublication: publication, didUpdateE2EEState: state.toLKType())
        }
    }
}

extension E2EEManager: RoomDelegate {
    public func room(_: Room, participant: LocalParticipant, didPublishTrack publication: LocalTrackPublication) {
        guard let participantIdentity = participant.identity else { return }
        requestContinuation.yield(.attach(publication, participantIdentity))
    }

    public func room(_: Room, participant: LocalParticipant, didUnpublishTrack publication: LocalTrackPublication) {
        guard let participantIdentity = participant.identity else { return }
        requestContinuation.yield(.detach([participantIdentity: publication.sid]))
    }

    public func room(_: Room, participant: RemoteParticipant, didSubscribeTrack publication: RemoteTrackPublication) {
        guard let participantIdentity = participant.identity else { return }
        requestContinuation.yield(.attachRemote(publication, participantIdentity))
    }

    public func room(_: Room, participant: RemoteParticipant, didUnsubscribeTrack publication: RemoteTrackPublication) {
        guard let participantIdentity = participant.identity else { return }
        requestContinuation.yield(.detach([participantIdentity: publication.sid]))
    }
}

// MARK: - Data Packet encryption

extension E2EEManager {
    func encrypt(data: Data) throws -> LKRTCEncryptedPacket {
        guard let room = _room,
              let identity = room.localParticipant.identity?.stringValue
        else {
            throw LiveKitError(.invalidState, message: "Room or participant identity is nil")
        }

        guard let cryptor = _state.dataCryptor else {
            throw LiveKitError(.invalidState, message: "Cryptor is nil")
        }

        let keyIndex = UInt32(keyProvider.getCurrentKeyIndex())
        guard let encryptedData = cryptor.encrypt(identity, keyIndex: keyIndex, data: data) else {
            throw LiveKitError(.encryptionFailed, message: "Failed to encrypt data packet")
        }

        return encryptedData
    }

    func handle(encryptedData: LKRTCEncryptedPacket, participantIdentity: String) throws -> Data {
        guard let cryptor = _state.dataCryptor else {
            throw LiveKitError(.invalidState, message: "Cryptor is nil")
        }

        guard let decryptedData = cryptor.decrypt(participantIdentity, encryptedPacket: encryptedData) else {
            throw LiveKitError(.decryptionFailed, message: "Failed to decrypt data packet")
        }

        return decryptedData
    }
}
