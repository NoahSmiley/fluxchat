import FluxE2EEFFI
import Foundation

/// What the call protocol core refused, in its words.
public struct CallCoreError: Error, Equatable, Sendable, CustomStringConvertible {
    public let code: Int32
    public let message: String

    public var description: String { message }
}

/// Which LiveKit room a frame key is for (docs/E2EE.md, "Frame keys"). The phone joins only the
/// voice room; screen keys are derived as everywhere else, and not used.
public enum FramePurpose: String, CaseIterable, Sendable {
    case voice, screen

    var code: UInt32 { self == .voice ? 0 : 1 }
}

/// A member of a call's group as everyone in it sees them.
public struct CallRosterEntry: Sendable, Equatable, Hashable {
    public let userId: String
    /// The device key's fingerprint, 32 lowercase hex digits.
    public let fingerprint: String

    public init(userId: String, fingerprint: String) {
        self.userId = userId
        self.fingerprint = fingerprint
    }
}

/// This device's call identity (docs/E2EE.md, "Identity"): an Ed25519 signing key, kept as its
/// 32-byte seed. It signs this device's KeyPackages and commits; it never encrypts anything and
/// never leaves the device.
public enum DeviceKey {
    public static let seedLength = 32

    /// A new seed (secret: keep it in the Keychain, on this device only).
    public static func generate() throws -> Data {
        var seed = FluxBytes(ptr: nil, len: 0)
        try check(withError { flux_identity_generate(&seed, $0) })
        return take(seed)
    }

    /// The first 16 bytes of SHA-256 of the seed's public key, as 32 lowercase hex digits.
    public static func fingerprint(of seed: Data) throws -> String {
        var out = FluxBytes(ptr: nil, len: 0)
        try seed.withSlice { slice in try check(withError { flux_identity_fingerprint(slice, &out, $0) }) }
        return String(decoding: take(out), as: UTF8.self)
    }

    /// The call code for an epoch authenticator (known-answer tests).
    static func callCode(authenticator: Data) -> String? {
        var out = FluxBytes(ptr: nil, len: 0)
        let code = authenticator.withSlice { flux_call_code($0, &out) }
        return code == FLUX_OK ? String(decoding: take(out), as: UTF8.self) : nil
    }
}

/// One device's member of one call's MLS group: crates/flux-e2ee, the desktop's protocol core,
/// through its C interface. Not thread-safe; CallE2EE uses it from the main actor only.
public final class CallMember {
    public struct Commit: Sendable, Equatable {
        /// MLSMessage (PrivateMessage) carrying the commit.
        public let commit: Data
        /// MLSMessage carrying the Welcome, when the commit adds anyone.
        public let welcome: Data?
        /// Proposed adds left out, with why.
        public let rejected: [(userId: String, reason: String)]

        public static func == (a: Commit, b: Commit) -> Bool {
            a.commit == b.commit && a.welcome == b.welcome && a.rejected.map(\.userId) == b.rejected.map(\.userId)
        }
    }

    public enum Applied: Sendable, Equatable {
        case advanced(epoch: UInt64)
        /// The commit took this member out; the group is gone.
        case removed
    }

    public let userId: String
    private let handle: OpaquePointer

    public init(identity seed: Data, userId: String) throws {
        var handle: OpaquePointer?
        try seed.withSlice { seed in
            try Data(userId.utf8).withSlice { user in
                try check(withError { flux_member_new(seed, user, &handle, $0) })
            }
        }
        guard let handle else { throw CallCoreError(code: FLUX_ERROR, message: "no member") }
        self.handle = handle
        self.userId = userId
    }

    deinit {
        flux_member_free(handle)
    }

    public var fingerprint: String {
        var out = FluxBytes(ptr: nil, len: 0)
        guard flux_member_fingerprint(handle, &out) == FLUX_OK else { return "" }
        return String(decoding: take(out), as: UTF8.self)
    }

    /// A fresh KeyPackage for `e2ee_key_package` or `e2ee_reset`; any earlier one no Welcome
    /// used is forgotten.
    public func keyPackage() throws -> Data {
        var out = FluxBytes(ptr: nil, len: 0)
        try check(withError { flux_member_key_package(handle, &out, $0) })
        return take(out)
    }

    public func createGroup() throws {
        try check(withError { flux_member_create_group(handle, $0) })
    }

    /// Joins from a Welcome; returns the epoch joined at.
    public func join(welcome: Data) throws -> UInt64 {
        var epoch: UInt64 = 0
        try welcome.withSlice { welcome in try check(withError { flux_member_join(handle, welcome, &epoch, $0) }) }
        return epoch
    }

    /// One commit for `e2ee_proposals`. Asked again at the same epoch with the same proposals,
    /// returns the same commit.
    public func commit(adds: [(userId: String, keyPackage: Data)], removes: [String]) throws -> Commit {
        var commit = FluxBytes(ptr: nil, len: 0)
        var welcome = FluxBytes(ptr: nil, len: 0)
        var rejected = FluxBytes(ptr: nil, len: 0)
        let parts = adds.flatMap { [Data($0.userId.utf8), $0.keyPackage] } + removes.map { Data($0.utf8) }
        try withSlices(parts) { slices in
            let addList = (0..<adds.count).map { FluxAdd(user_id: slices[2 * $0], key_package: slices[2 * $0 + 1]) }
            let removeList = Array(slices[(2 * adds.count)...])
            try addList.withUnsafeBufferPointer { addPointer in
                try removeList.withUnsafeBufferPointer { removePointer in
                    try check(withError {
                        flux_member_commit(handle, addPointer.baseAddress, adds.count, removePointer.baseAddress, removes.count,
                                           &commit, &welcome, &rejected, $0)
                    })
                }
            }
        }
        let welcomeBytes = take(welcome)
        return Commit(commit: take(commit), welcome: welcomeBytes.isEmpty ? nil : welcomeBytes,
                      rejected: Self.pairs(take(rejected)).map { (userId: $0.0, reason: $0.1) })
    }

    /// Applies the commit the server accepted: ours is merged, anyone else's processed.
    public func applyCommit(_ bytes: Data) throws -> Applied {
        var removed = false
        var epoch: UInt64 = 0
        try bytes.withSlice { slice in try check(withError { flux_member_apply_commit(handle, slice, &removed, &epoch, $0) }) }
        return removed ? .removed : .advanced(epoch: epoch)
    }

    /// Forgets the group (before `e2ee_reset`, or when leaving).
    public func leaveGroup() {
        _ = flux_member_leave_group(handle)
    }

    public var epoch: UInt64? {
        var inGroup = false
        var epoch: UInt64 = 0
        guard flux_member_epoch(handle, &inGroup, &epoch) == FLUX_OK, inGroup else { return nil }
        return epoch
    }

    public var inGroup: Bool { epoch != nil }

    /// The group's members in leaf order, this one included.
    public func members() -> [CallRosterEntry] {
        var out = FluxBytes(ptr: nil, len: 0)
        guard flux_member_members(handle, &out) == FLUX_OK else { return [] }
        let bytes = [UInt8](take(out))
        var entries: [CallRosterEntry] = []
        var at = 0
        while at + 4 <= bytes.count {
            let length = Int(UInt32(bigEndian: bytes[at..<at + 4].withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }))
            at += 4
            guard at + length + 16 <= bytes.count else { break }
            let user = String(decoding: bytes[at..<at + length], as: UTF8.self)
            at += length
            let fingerprint = bytes[at..<at + 16].map { String(format: "%02x", $0) }.joined()
            at += 16
            entries.append(CallRosterEntry(userId: user, fingerprint: fingerprint))
        }
        return entries
    }

    /// MLS-Exporter("flux/e2ee/v1/frame", purpose || 0x00 || user id, 32): the frame key material
    /// for `userId` in `purpose`'s room at the current epoch.
    public func frameSecret(for userId: String, purpose: FramePurpose) throws -> Data {
        var secret = Data(count: 32)
        try Data(userId.utf8).withSlice { user in
            try secret.withUnsafeMutableBytes { out in
                try check(withError {
                    flux_member_frame_secret(handle, user, purpose.code, out.baseAddress!.assumingMemoryBound(to: UInt8.self), $0)
                })
            }
        }
        return secret
    }

    /// The call code for the current epoch: 30 digits in six groups of five.
    public func callCode() throws -> String {
        var out = FluxBytes(ptr: nil, len: 0)
        try check(withError { flux_member_call_code(handle, &out, $0) })
        return String(decoding: take(out), as: UTF8.self)
    }

    /// Length-prefixed pairs (u32 big-endian lengths), as the interface lists rejected adds.
    private static func pairs(_ data: Data) -> [(String, String)] {
        let bytes = [UInt8](data)
        var out: [(String, String)] = []
        var at = 0
        func next() -> String? {
            guard at + 4 <= bytes.count else { return nil }
            let length = Int(UInt32(bigEndian: bytes[at..<at + 4].withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }))
            at += 4
            guard at + length <= bytes.count else { return nil }
            defer { at += length }
            return String(decoding: bytes[at..<at + length], as: UTF8.self)
        }
        while let user = next(), let reason = next() { out.append((user, reason)) }
        return out
    }
}

// MARK: - The C interface

/// Copies bytes the library handed out and frees (and wipes) its copy.
private func take(_ bytes: FluxBytes) -> Data {
    defer { flux_bytes_free(bytes) }
    guard let pointer = bytes.ptr, bytes.len > 0 else { return Data() }
    return Data(bytes: pointer, count: bytes.len)
}

/// Runs a call that reports its error text, and returns its code with the text.
private func withError(_ call: (UnsafeMutablePointer<FluxBytes>) -> Int32) -> (Int32, String) {
    var error = FluxBytes(ptr: nil, len: 0)
    let code = call(&error)
    let text = String(decoding: take(error), as: UTF8.self)
    return (code, text)
}

private func check(_ result: (Int32, String)) throws {
    guard result.0 == FLUX_OK else { throw CallCoreError(code: result.0, message: result.1.isEmpty ? "error \(result.0)" : result.1) }
}

extension Data {
    /// The bytes as a slice for one call.
    fileprivate func withSlice<R>(_ body: (FluxSlice) throws -> R) rethrows -> R {
        try withUnsafeBytes { raw in
            try body(FluxSlice(ptr: raw.baseAddress?.assumingMemoryBound(to: UInt8.self), len: raw.count))
        }
    }
}

/// Several byte strings as slices into one buffer, all valid for the length of `body`.
private func withSlices<R>(_ parts: [Data], _ body: ([FluxSlice]) throws -> R) rethrows -> R {
    var joined = [UInt8]()
    var ranges: [(Int, Int)] = []
    for part in parts {
        ranges.append((joined.count, part.count))
        joined.append(contentsOf: part)
    }
    return try joined.withUnsafeBufferPointer { buffer in
        let slices = ranges.map { offset, count in
            FluxSlice(ptr: count == 0 ? nil : buffer.baseAddress.map { $0 + offset }, len: count)
        }
        return try body(slices)
    }
}
