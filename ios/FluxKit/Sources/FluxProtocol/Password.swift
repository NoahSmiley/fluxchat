import CArgon2
import CryptoKit
import Foundation

/// The Athion password's keys and the DM vault, as the Flux app and athion.me make them
/// (docs/E2EE.md, "The password"; src/lib/password/derive.ts and vault.ts rule for rule): Argon2id
/// over the NFKC password and the account's salt gives a 32-byte master; HKDF-SHA-256 with an empty
/// salt turns it into Flux's authKey (what Flux's server passes on to Athion) and the unlockKey,
/// which opens the vault Athion keeps (athion.me's own key is the website's alone: no Flux app makes
/// it). CryptoKit has no Argon2id, so it is the reference C (CArgon2, vendored unchanged); each step
/// is checked against the shared fixtures and vectors the desktop's own code made.
public enum Password {
    /// The least cost a client derives with, and the most (Athion's prelogin serves the cost). A
    /// server serving less would make the authKey it receives cheap to guess the password from;
    /// more, a denial of service.
    public static let floor = (m: 65536, t: 3, p: 1)
    public static let ceiling = (m: 1_048_576, t: 10, p: 4)
    /// What a new password is derived with: 128 MiB, three passes, one lane.
    public static let issued = Kdf(alg: "argon2id", m: 131072, t: 3, p: 1)
    private static let saltLength = 16

    /// Argon2id's cost, as Athion's prelogin serves it: memory in KiB, passes, lanes.
    public struct Kdf: Codable, Equatable, Sendable {
        public var alg: String
        public var m: Int
        public var t: Int
        public var p: Int

        public init(alg: String, m: Int, t: Int, p: Int) {
            self.alg = alg
            self.m = m
            self.t = t
            self.p = p
        }

        /// Whether this computer would derive with it: argon2id, within the floor and the ceiling.
        public var acceptable: Bool {
            alg == "argon2id" && (floor.m...ceiling.m).contains(m) && (floor.t...ceiling.t).contains(t) && (floor.p...ceiling.p).contains(p)
        }
    }

    /// Whose Argon2 cost a pin holds: an account's, by its id (what the phone knows it by once
    /// signed in, which a server can't move by naming another email), or a login's, for signing
    /// in, before the account is known. Neither is forgotten when the password changes: the cost
    /// Athion issues doesn't.
    public enum PinOwner: Sendable, Hashable {
        case user(String)
        case login(String)

        public var key: String {
            switch self {
            case .user(let id): "user:" + id
            case .login(let login): "login:" + Password.loginKey(login)
            }
        }
    }

    /// A login as Athion and the server match it: the ends trimmed as JavaScript trims, lowercased
    /// (src/stores/password.ts loginKey).
    public static func loginKey(_ login: String) -> String {
        // JavaScript's white space and line terminators (FluxDM's JS.trim): U+FEFF is one, U+0085 isn't.
        let space: Set<UInt32> = [0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006,
                                  0x2007, 0x2008, 0x2009, 0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF]
        var scalars = Substring(login).unicodeScalars[...]
        while let first = scalars.first, space.contains(first.value) { scalars = scalars.dropFirst() }
        while let last = scalars.last, space.contains(last.value) { scalars = scalars.dropLast() }
        return String(String.UnicodeScalarView(scalars)).lowercased()
    }

    /// The pin a cost Athion took moves `pinned` to (src/stores/password.ts pinKdf): the cost no
    /// higher than what this app issues, so a server's made-up success can't pin a cost that locks
    /// the phone out, and each of its parts only ever up.
    public static func raisedPin(_ pinned: Kdf?, _ kdf: Kdf) -> Kdf {
        let capped = Kdf(alg: kdf.alg, m: min(kdf.m, issued.m), t: min(kdf.t, issued.t), p: min(kdf.p, issued.p))
        guard let pinned else { return capped }
        return Kdf(alg: capped.alg, m: max(capped.m, pinned.m), t: max(capped.t, pinned.t), p: max(capped.p, pinned.p))
    }

    /// Where the pins that hold for a signed-in account are kept: its own (by user id), and each of
    /// its logins' (its email and its username), as src/stores/password.ts pinKeys.
    public static func pinOwners(userId: String, email: String?, username: String?) -> [PinOwner] {
        [.user(userId)] + [email, username].compactMap { login in
            guard let login, !loginKey(login).isEmpty else { return nil }
            return .login(login)
        }
    }

    /// The higher of two pins in each of its parts.
    public static func stronger(_ a: Kdf?, _ b: Kdf?) -> Kdf? {
        guard let a else { return b }
        guard let b else { return a }
        return Kdf(alg: a.alg, m: max(a.m, b.m), t: max(a.t, b.t), p: max(a.p, b.p))
    }

    /// A cost below the pin in any part, which this app refuses to derive with.
    public static func below(_ kdf: Kdf, _ pinned: Kdf?) -> Bool {
        guard let pinned else { return false }
        return kdf.m < pinned.m || kdf.t < pinned.t || kdf.p < pinned.p
    }

    public struct Keys: Sendable {
        /// Flux's key, base64url, no padding: what Athion checks for Flux. It signs in to nothing on athion.me.
        public let authKey: String
        public let unlockKey: SymmetricKey
    }

    /// The cost a server served isn't one this app derives with (or the salt isn't 16 bytes).
    public struct WeakKdf: Error, Equatable, LocalizedError {
        public init() {}

        public var errorDescription: String? {
            "Athion asked for a password check this app doesn't do. Try again later."
        }
    }

    /// The reference implementation refused: an Argon2 error code (parameters outside its range, or
    /// no memory for them).
    public struct Argon2Failed: Error, Equatable, LocalizedError {
        public let code: Int32

        public var errorDescription: String? {
            String(cString: argon2_error_message(code))
        }
    }

    /// The password's keys, with the salt and cost Athion keeps for the account. A cost outside the
    /// floor and the ceiling (or none), or a salt that isn't 22 base64url characters making 16
    /// bytes, is refused with WeakKdf before anything is derived. At the issued cost it takes
    /// 128 MiB and about a second, synchronously: callers run it off the main actor.
    public static func derive(password: String, salt: String, kdf: Kdf?) throws -> Keys {
        guard let kdf, kdf.acceptable else { throw WeakKdf() }
        return keys(master: try argon2Master(password: password, salt: try saltBytes(salt), kdf: kdf))
    }

    /// Argon2id, version 1.3, over the NFKC password's UTF-8: 32 bytes, at any cost. For tests of
    /// the format only, as the desktop's is: `derive` checks the cost, and this runs Argon2id
    /// whatever `kdf.alg` says.
    public static func argon2Master(password: String, salt: Data, kdf: Kdf) throws -> Data {
        guard let m = UInt32(exactly: kdf.m), let t = UInt32(exactly: kdf.t), let p = UInt32(exactly: kdf.p) else {
            throw Argon2Failed(code: ARGON2_INCORRECT_PARAMETER.rawValue)
        }
        var secret = Data(password.precomposedStringWithCompatibilityMapping.utf8)
        // This copy of the password's bytes doesn't outlive the call (a String can't be wiped).
        defer { secret.resetBytes(in: 0..<secret.count) }
        var master = Data(count: 32)
        let code = secret.withUnsafeBytes { pwd in
            salt.withUnsafeBytes { salt in
                master.withUnsafeMutableBytes { out in
                    argon2_hash(t, m, p, pwd.baseAddress, pwd.count, salt.baseAddress, salt.count, out.baseAddress, out.count,
                                nil, 0, Argon2_id, ARGON2_VERSION_13.rawValue)
                }
            }
        }
        guard code == ARGON2_OK.rawValue else { throw Argon2Failed(code: code) }
        return master
    }

    /// A new password's salt: 16 random bytes, base64url.
    public static func newSalt() -> String {
        base64URL(randomBytes(saltLength))
    }

    /// A new V, base64url: what every key backup version's backup key is sealed with.
    public static func newVaultKey() -> String {
        base64URL(randomBytes(32))
    }

    /// The salt's 16 bytes, from exactly 22 base64url characters (/^[A-Za-z0-9_-]{22}$/), or
    /// WeakKdf. The bits past the 16th byte are dropped, as the desktop's atob drops them.
    static func saltBytes(_ salt: String) throws -> Data {
        let base64URLByte = { (c: UInt8) in
            (0x41...0x5A).contains(c) || (0x61...0x7A).contains(c) || (0x30...0x39).contains(c) || c == 0x2D || c == 0x5F
        }
        guard salt.utf8.count == 22, salt.utf8.allSatisfy(base64URLByte), let bytes = fromBase64URL(salt), bytes.count == saltLength else {
            throw WeakKdf()
        }
        return bytes
    }

    /// From the system's cryptographic random generator, through CryptoKit.
    private static func randomBytes(_ count: Int) -> Data {
        SymmetricKey(size: SymmetricKeySize(bitCount: count * 8)).withUnsafeBytes { Data($0) }
    }

    /// The keys from Argon2id's 32-byte output.
    public static func keys(master: Data) -> Keys {
        let ikm = SymmetricKey(data: master)
        func derive(_ info: String) -> Data {
            HKDF<SHA256>.deriveKey(inputKeyMaterial: ikm, salt: Data(), info: Data(info.utf8), outputByteCount: 32).withUnsafeBytes { Data($0) }
        }
        return Keys(authKey: base64URL(derive("athion-auth-flux-v1")), unlockKey: SymmetricKey(data: derive("athion-dm-unlock-v1")))
    }

    public enum VaultError: Error, LocalizedError {
        /// The vault doesn't open with this password (another password's, or not a vault).
        case mismatch

        public var errorDescription: String? {
            "That password doesn't open your messages"
        }
    }

    /// V, as base64url, from the vault Athion keeps ("v1." IV "." AES-256-GCM(unlockKey, V)).
    public static func openVault(_ vault: String, unlockKey: SymmetricKey) throws -> String {
        let parts = vault.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "v1", let iv = fromBase64URL(String(parts[1])), let sealed = fromBase64URL(String(parts[2])),
              iv.count == 12, sealed.count == 48 else { throw VaultError.mismatch }
        do {
            let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: iv), ciphertext: sealed.prefix(32), tag: sealed.suffix(16))
            return base64URL(try AES.GCM.open(box, using: unlockKey, authenticating: Data("athion-dm-vault-v1".utf8)))
        } catch {
            throw VaultError.mismatch
        }
    }

    /// V sealed with the unlockKey, for Athion to keep.
    public static func sealVault(_ vaultKey: String, unlockKey: SymmetricKey) throws -> String {
        guard let v = fromBase64URL(vaultKey), v.count == 32 else { throw VaultError.mismatch }
        let box = try AES.GCM.seal(v, using: unlockKey, authenticating: Data("athion-dm-vault-v1".utf8))
        return "v1.\(base64URL(Data(box.nonce)))." + base64URL(box.ciphertext + box.tag)
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    static func fromBase64URL(_ text: String) -> Data? {
        var b64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        b64 += String(repeating: "=", count: (4 - b64.count % 4) % 4)
        return Data(base64Encoded: b64)
    }
}
