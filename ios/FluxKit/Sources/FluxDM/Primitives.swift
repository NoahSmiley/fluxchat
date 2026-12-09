import CryptoKit
import FluxProtocol
import Foundation

// Building blocks of DM key backups and re-sharing (src/lib/dm-keys/primitives.ts, with
// src/lib/e2ee/base64.ts): P-256 keys as JWKs and their ids, AES-256-GCM with associated data,
// HKDF-SHA-256, and text exactly as JavaScript writes it where it is signed or compared. Every
// label, separator and layout here is part of a stored or wire format.

/// A failure of the building blocks: a key that isn't one, a seal that doesn't open.
public enum DMCryptoError: Error, Equatable, Sendable {
    case badKey
    case badBase64
    case notOpened
}

// MARK: - Base64, as btoa and atob

public enum Base64 {
    /// btoa over the bytes: standard alphabet, padded.
    public static func encode(_ bytes: some DataProtocol) -> String {
        Data(bytes).base64EncodedString()
    }

    /// atob, the HTML spec's forgiving-base64 decode: ASCII whitespace is dropped, the padding is
    /// optional, leftover bits are discarded. Anything else isn't base64 (throws, as atob does).
    public static func decode(_ text: String) throws -> Data {
        var chars = Array(text.utf8).filter { !($0 == 0x20 || $0 == 0x09 || $0 == 0x0A || $0 == 0x0C || $0 == 0x0D) }
        if chars.count % 4 == 0 {
            if chars.last == UInt8(ascii: "=") { chars.removeLast() }
            if chars.last == UInt8(ascii: "=") { chars.removeLast() }
        }
        if chars.count % 4 == 1 { throw DMCryptoError.badBase64 }
        var out = Data()
        out.reserveCapacity(chars.count * 3 / 4)
        var buffer: UInt32 = 0
        var bits = 0
        for c in chars {
            let value: UInt32
            switch c {
            case UInt8(ascii: "A")...UInt8(ascii: "Z"): value = UInt32(c - UInt8(ascii: "A"))
            case UInt8(ascii: "a")...UInt8(ascii: "z"): value = UInt32(c - UInt8(ascii: "a")) + 26
            case UInt8(ascii: "0")...UInt8(ascii: "9"): value = UInt32(c - UInt8(ascii: "0")) + 52
            case UInt8(ascii: "+"): value = 62
            case UInt8(ascii: "/"): value = 63
            default: throw DMCryptoError.badBase64
            }
            buffer = (buffer << 6) | value
            bits += 6
            if bits >= 8 {
                bits -= 8
                out.append(UInt8((buffer >> UInt32(bits)) & 0xFF))
            }
        }
        return out
    }

    /// base64url without padding (primitives.ts toBase64Url).
    public static func url(_ bytes: some DataProtocol) -> String {
        encode(bytes).replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// base64url as WebCrypto's JWK import reads it: only [A-Za-z0-9_-], no padding, a length
    /// base64 can have; nil for anything else.
    static func strictURL(_ text: String) -> Data? {
        let units = Array(text.utf8)
        guard units.count % 4 != 1, units.allSatisfy({ c in
            (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A) || (c >= 0x30 && c <= 0x39) || c == 0x2D || c == 0x5F
        }) else { return nil }
        return try? fromURL(text)
    }

    /// primitives.ts fromBase64Url: the URL alphabet put back, padded, then atob.
    public static func fromURL(_ text: String) throws -> Data {
        let b64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        return try decode(b64 + String(repeating: "=", count: (4 - b64.utf16.count % 4) % 4))
    }
}

// MARK: - Text as JavaScript makes it

/// `a === b` on two strings as JavaScript compares them: code unit for code unit. Swift's `==`
/// takes canonically equivalent strings ("K" and the Kelvin sign) for equal; an id or key that
/// came from elsewhere is compared with this.
func same(_ a: String?, _ b: String?) -> Bool {
    switch (a, b) {
    case (nil, nil): true
    case let (a?, b?): a.utf8.elementsEqual(b.utf8)
    default: false
    }
}

extension String {
    /// Only ASCII: every id and key this code makes is, so one that isn't is nobody's.
    var isASCII: Bool { utf8.allSatisfy { $0 < 0x80 } }
}

/// JSON read as JSON.parse reads it, for what comes from another app or the server and is then
/// read on both the phone and the desktop (a wire key, a backup's ring, a re-share): a member given
/// twice is its last value, in its first place; a lone surrogate is kept (as U+FFFD, the one thing
/// a Swift string can't hold); whitespace is JSON's four. Foundation's readers differ on each.
enum JSJSON {
    indirect enum Value {
        case object([(String, Value)])
        case array([Value])
        case string(String)
        /// The number as written.
        case number(String)
        case bool(Bool)
        case null

        /// Canonical JSON text of the value, for Foundation's decoders.
        var text: String {
            switch self {
            case .object(let members): return "{" + members.map { JSText.quote($0.0) + ":" + $0.1.text }.joined(separator: ",") + "}"
            case .array(let items): return "[" + items.map(\.text).joined(separator: ",") + "]"
            case .string(let s): return JSText.quote(s)
            case .number(let n): return n
            case .bool(let b): return b ? "true" : "false"
            case .null: return "null"
            }
        }
    }

    struct Malformed: Error {}

    static func parse(_ text: String) throws -> Value {
        var reader = Reader(units: Array(text.utf16))
        reader.space()
        let value = try reader.value(depth: 0)
        reader.space()
        guard reader.i == reader.units.count else { throw Malformed() }
        return value
    }

    /// The text as canonical JSON (each member once, as JSON.parse keeps it), for JSONDecoder.
    static func data(_ text: String) throws -> Data {
        Data(try parse(text).text.utf8)
    }

    private struct Reader {
        let units: [UInt16]
        var i = 0

        mutating func space() {
            while i < units.count, [0x20, 0x09, 0x0A, 0x0D].contains(units[i]) { i += 1 }
        }

        mutating func expect(_ unit: UInt16) throws {
            guard i < units.count, units[i] == unit else { throw Malformed() }
            i += 1
        }

        mutating func literal(_ word: String) throws {
            for unit in word.utf16 { try expect(unit) }
        }

        mutating func value(depth: Int) throws -> Value {
            guard depth < 512, i < units.count else { throw Malformed() }
            switch units[i] {
            case 0x7B:
                i += 1
                var members: [(String, Value)] = []
                space()
                if i < units.count, units[i] == 0x7D { i += 1; return .object(members) }
                while true {
                    space()
                    let key = try string()
                    space()
                    try expect(0x3A)
                    space()
                    let item = try value(depth: depth + 1)
                    // Given again: its last value, where it first came.
                    if let at = members.firstIndex(where: { same($0.0, key) }) { members[at].1 = item } else { members.append((key, item)) }
                    space()
                    guard i < units.count else { throw Malformed() }
                    if units[i] == 0x2C { i += 1; continue }
                    try expect(0x7D)
                    return .object(members)
                }
            case 0x5B:
                i += 1
                var items: [Value] = []
                space()
                if i < units.count, units[i] == 0x5D { i += 1; return .array(items) }
                while true {
                    space()
                    items.append(try value(depth: depth + 1))
                    space()
                    guard i < units.count else { throw Malformed() }
                    if units[i] == 0x2C { i += 1; continue }
                    try expect(0x5D)
                    return .array(items)
                }
            case 0x22: return .string(try string())
            case 0x74: try literal("true"); return .bool(true)
            case 0x66: try literal("false"); return .bool(false)
            case 0x6E: try literal("null"); return .null
            default: return .number(try number())
            }
        }

        mutating func number() throws -> String {
            let start = i
            func digits() -> Int {
                let from = i
                while i < units.count, units[i] >= 0x30, units[i] <= 0x39 { i += 1 }
                return i - from
            }
            if i < units.count, units[i] == 0x2D { i += 1 }
            guard i < units.count else { throw Malformed() }
            if units[i] == 0x30 { i += 1 } else if digits() == 0 { throw Malformed() }
            if i < units.count, units[i] == 0x2E {
                i += 1
                guard digits() > 0 else { throw Malformed() }
            }
            if i < units.count, units[i] == 0x65 || units[i] == 0x45 {
                i += 1
                if i < units.count, units[i] == 0x2B || units[i] == 0x2D { i += 1 }
                guard digits() > 0 else { throw Malformed() }
            }
            return String(decoding: units[start..<i], as: UTF16.self)
        }

        mutating func string() throws -> String {
            try expect(0x22)
            var out: [UInt16] = []
            while true {
                guard i < units.count else { throw Malformed() }
                let u = units[i]
                i += 1
                switch u {
                case 0x22: return String(decoding: out, as: UTF16.self)
                case 0x00..<0x20: throw Malformed()
                case 0x5C:
                    guard i < units.count else { throw Malformed() }
                    let e = units[i]
                    i += 1
                    switch e {
                    case 0x22, 0x5C, 0x2F: out.append(e)
                    case 0x62: out.append(0x08)
                    case 0x66: out.append(0x0C)
                    case 0x6E: out.append(0x0A)
                    case 0x72: out.append(0x0D)
                    case 0x74: out.append(0x09)
                    case 0x75:
                        let hex = i + 4 <= units.count ? units[i..<(i + 4)] : []
                        guard hex.count == 4, hex.allSatisfy({ ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x41 && $0 <= 0x46) || ($0 >= 0x61 && $0 <= 0x66) }),
                              let code = UInt16(String(decoding: hex, as: UTF16.self), radix: 16) else { throw Malformed() }
                        out.append(code)
                        i += 4
                    default: throw Malformed()
                    }
                default: out.append(u)
                }
            }
        }
    }
}

public enum JS {
    /// `a < b` on two strings as JavaScript compares them: by UTF-16 code unit.
    public static func less(_ a: String, _ b: String) -> Bool {
        a.utf16.lexicographicallyPrecedes(b.utf16)
    }

    /// `new Date().toISOString()`: UTC, milliseconds, "Z".
    public static func isoString(_ date: Date = Date()) -> String {
        let ms = (date.timeIntervalSince1970 * 1000).rounded(.down)
        return isoString(ms: ms)
    }

    static func isoString(ms: Double) -> String {
        let seconds = (ms / 1000).rounded(.down)
        let date = Date(timeIntervalSince1970: seconds)
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let c = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
        let millis = Int(ms - seconds * 1000)
        return String(format: "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ", c.year!, c.month!, c.day!, c.hour!, c.minute!, c.second!, millis)
    }

    /// `Date.parse` for the times the apps and the server write (ISO 8601: a date, a time with any
    /// fraction, and "Z" or an offset), in milliseconds; nil where JavaScript gives NaN.
    public static func parseDate(_ text: String) -> Double? {
        let pattern = #"^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?(Z|[+-]\d{2}:\d{2})?$"#
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let m = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else { return nil }
        func group(_ i: Int) -> String? {
            guard let range = Range(m.range(at: i), in: text) else { return nil }
            return String(text[range])
        }
        var components = DateComponents()
        components.calendar = Calendar(identifier: .gregorian)
        components.timeZone = TimeZone(identifier: "UTC")
        components.year = Int(group(1)!)
        components.month = Int(group(2)!)
        components.day = Int(group(3)!)
        components.hour = group(4).flatMap(Int.init) ?? 0
        components.minute = group(5).flatMap(Int.init) ?? 0
        components.second = group(6).flatMap(Int.init) ?? 0
        guard let month = components.month, (1...12).contains(month), let day = components.day, (1...31).contains(day),
              components.hour! < 24, components.minute! < 60, components.second! < 60,
              let base = components.date else { return nil }
        var ms = (base.timeIntervalSince1970 * 1000).rounded()
        if let fraction = group(7) {
            ms += Double(String(fraction.prefix(3)).padding(toLength: 3, withPad: "0", startingAt: 0)) ?? 0
        }
        if let zone = group(8), zone != "Z" {
            let sign: Double = zone.hasPrefix("-") ? -1 : 1
            let parts = zone.dropFirst().split(separator: ":").compactMap { Double($0) }
            ms -= sign * (parts[0] * 60 + parts[1]) * 60_000
        } else if group(8) == nil, group(4) != nil {
            // A date-time without a zone is local time in JavaScript; the apps never write one.
            ms -= Double(TimeZone.current.secondsFromGMT(for: base)) * 1000
        }
        return ms
    }

    /// String.prototype.trim: JavaScript's white space and line terminators off both ends (which
    /// aren't Foundation's: U+FEFF is one, U+0085 isn't).
    public static func trim(_ text: String) -> String {
        let space: Set<UInt32> = [0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006,
                                  0x2007, 0x2008, 0x2009, 0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF]
        var scalars = Substring(text).unicodeScalars[...]
        while let first = scalars.first, space.contains(first.value) { scalars = scalars.dropFirst() }
        while let last = scalars.last, space.contains(last.value) { scalars = scalars.dropLast() }
        return String(String.UnicodeScalarView(scalars))
    }

    /// Milliseconds since 1970, as `Date.now()`.
    public static func now() -> Double {
        (Date().timeIntervalSince1970 * 1000).rounded(.down)
    }
}

/// A value JSON.stringify writes the same way here: what signatures and statements are made over.
public indirect enum JSText: Equatable, Sendable {
    case string(String)
    case int(Int)
    case bool(Bool)
    case null
    case array([JSText])
    /// Members in the order given, as a JavaScript object keeps them.
    case object([(String, JSText)])

    public static func == (a: JSText, b: JSText) -> Bool { a.text == b.text }

    /// JSON.stringify's text (ES2019 well-formed): `"`, `\` and the C0 controls escaped (\b \f \n
    /// \r \t by name, the rest as \u00xx), lone surrogates as \udxxx, nothing else: not "/", not
    /// U+2028, not non-ASCII.
    public var text: String {
        switch self {
        case .string(let s): return Self.quote(s)
        case .int(let n): return String(n)
        case .bool(let b): return b ? "true" : "false"
        case .null: return "null"
        case .array(let items): return "[" + items.map(\.text).joined(separator: ",") + "]"
        case .object(let members): return "{" + members.map { Self.quote($0.0) + ":" + $0.1.text }.joined(separator: ",") + "}"
        }
    }

    public var utf8: Data { Data(text.utf8) }

    static func quote(_ s: String) -> String {
        var out = "\""
        let units = Array(s.utf16)
        var i = 0
        func hex(_ u: UInt16) -> String { "\\u" + String(format: "%04x", u) }
        while i < units.count {
            let u = units[i]
            switch u {
            case 0x22: out += "\\\""
            case 0x5C: out += "\\\\"
            case 0x08: out += "\\b"
            case 0x0C: out += "\\f"
            case 0x0A: out += "\\n"
            case 0x0D: out += "\\r"
            case 0x09: out += "\\t"
            case 0x00..<0x20: out += hex(u)
            case 0xD800...0xDBFF:
                if i + 1 < units.count, (0xDC00...0xDFFF).contains(units[i + 1]) {
                    out += String(utf16CodeUnits: [u, units[i + 1]], count: 2)
                    i += 1
                } else {
                    out += hex(u)
                }
            case 0xDC00...0xDFFF: out += hex(u)
            default: out += String(utf16CodeUnits: [u], count: 1)
            }
            i += 1
        }
        return out + "\""
    }
}

// MARK: - Bytes

enum Bytes {
    static func utf8(_ text: String) -> Data { Data(text.utf8) }

    /// `new TextDecoder().decode(bytes)`: UTF-8, a leading byte order mark dropped, anything
    /// malformed as U+FFFD.
    static func text(_ bytes: Data) -> String {
        let body = bytes.starts(with: [0xEF, 0xBB, 0xBF]) ? bytes.dropFirst(3) : bytes[...]
        return String(decoding: body, as: UTF8.self)
    }

    static func random(_ n: Int) -> Data {
        var out = Data(count: n)
        let status = out.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, n, $0.baseAddress!) }
        precondition(status == errSecSuccess, "no random bytes")
        return out
    }

    static func sha256(_ parts: Data...) -> Data {
        var hasher = SHA256()
        for part in parts { hasher.update(data: part) }
        return Data(hasher.finalize())
    }

    /// Associated data: the parts as UTF-8, each followed by a zero byte.
    static func aad(_ parts: String...) -> Data {
        aad(parts)
    }

    static func aad(_ parts: [String]) -> Data {
        var out = Data()
        for part in parts {
            out.append(contentsOf: part.utf8)
            out.append(0)
        }
        return out
    }
}

// MARK: - JWKs and keys

/// A P-256 key as a JWK, the form keys are stored, backed up and sent in. The fields WebCrypto
/// writes; a key made here is written the way WebCrypto exports one.
public struct JWK: Codable, Equatable, Hashable, Sendable {
    public var crv: String?
    public var d: String?
    public var ext: Bool?
    public var key_ops: [String]?
    public var kty: String?
    /// Never written here; kept because WebCrypto refuses to import a key whose `use` isn't "enc".
    public var use: String?
    public var x: String?
    public var y: String?

    public init(crv: String? = "P-256", d: String? = nil, ext: Bool? = nil, key_ops: [String]? = nil, kty: String? = "EC",
                use: String? = nil, x: String?, y: String?) {
        self.crv = crv
        self.d = d
        self.ext = ext
        self.key_ops = key_ops
        self.kty = kty
        self.use = use
        self.x = x
        self.y = y
    }

    /// What WebCrypto's import would refuse in the JWK as it came, besides its coordinates: an `ext`
    /// JavaScript reads as false, a `key_ops` that isn't a list of strings, a `use` that isn't a
    /// string. Not written back.
    var refusedOnImport = false

    enum CodingKeys: String, CodingKey {
        case crv, d, ext, key_ops, kty, use, x, y
    }

    /// Lenient as the desktop's checks are (only x, y and d are ever checked for type): a field of
    /// another type counts as absent, and what WebCrypto would make of it is kept for importing.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        crv = try? c.decodeIfPresent(String.self, forKey: .crv)
        d = try? c.decodeIfPresent(String.self, forKey: .d)
        ext = try? c.decodeIfPresent(Bool.self, forKey: .ext)
        key_ops = try? c.decodeIfPresent([String].self, forKey: .key_ops)
        kty = try? c.decodeIfPresent(String.self, forKey: .kty)
        use = try? c.decodeIfPresent(String.self, forKey: .use)
        x = try? c.decodeIfPresent(String.self, forKey: .x)
        y = try? c.decodeIfPresent(String.self, forKey: .y)
        // WebIDL's conversions: `ext` by ToBoolean (false, 0, "" and null are false), `key_ops` a
        // sequence of strings, `use` a string.
        if c.contains(.ext), ext == nil {
            let raw = try? c.decode(JSONValue.self, forKey: .ext)
            switch raw {
            case .number(let n)?: refusedOnImport = n == 0 || n.isNaN
            case .string(let s)?: refusedOnImport = s.isEmpty
            case .null?, nil: refusedOnImport = true
            default: break
            }
        }
        if c.contains(.key_ops), key_ops == nil { refusedOnImport = true }
        if c.contains(.use), use == nil { refusedOnImport = true }
    }

    public static func == (a: JWK, b: JWK) -> Bool {
        same(a.crv, b.crv) && same(a.d, b.d) && a.ext == b.ext && a.key_ops == b.key_ops && same(a.kty, b.kty) && same(a.use, b.use)
            && same(a.x, b.x) && same(a.y, b.y)
    }

    public func hash(into hasher: inout Hasher) {
        for part in [crv, d, kty, use, x, y] { hasher.combine(part.map { Array($0.utf8) }) }
    }

    /// Only {kty, crv, x, y}: what importPublic and toWireKey keep of a key.
    public var publicOnly: JWK { JWK(crv: crv, kty: kty, x: x, y: y) }

    /// The JSON toWireKey writes: `{kty, crv, x, y}` in that order, absent members left out.
    var wireText: JSText {
        var members: [(String, JSText)] = []
        if let kty { members.append(("kty", .string(kty))) }
        if let crv { members.append(("crv", .string(crv))) }
        if let x { members.append(("x", .string(x))) }
        if let y { members.append(("y", .string(y))) }
        return .object(members)
    }
}

/// A key pair as JWKs (primitives.ts KeyPairJwk).
public struct KeyPairJWK: Codable, Equatable, Sendable {
    public var publicKey: JWK
    public var privateKey: JWK

    public init(publicKey: JWK, privateKey: JWK) {
        self.publicKey = publicKey
        self.privateKey = privateKey
    }
}

enum Keys {
    /// WebCrypto's export of an ECDH pair made extractable.
    static func newPair() -> KeyPairJWK {
        exportPair(P256.KeyAgreement.PrivateKey())
    }

    static func exportPair(_ key: P256.KeyAgreement.PrivateKey) -> KeyPairJWK {
        let point = key.publicKey.x963Representation
        let x = Base64.url(point[1..<33])
        let y = Base64.url(point[33..<65])
        return KeyPairJWK(
            publicKey: JWK(crv: "P-256", ext: true, key_ops: [], kty: "EC", x: x, y: y),
            privateKey: JWK(crv: "P-256", d: Base64.url(key.rawRepresentation), ext: true, key_ops: ["deriveKey", "deriveBits"], kty: "EC", x: x, y: y)
        )
    }

    /// The public JWK WebCrypto exports for a key (a device key's or a signing key's public half).
    static func publicJWK(x963 point: Data, ops: [String]) -> JWK {
        JWK(crv: "P-256", ext: true, key_ops: ops, kty: "EC", x: Base64.url(point[1..<33]), y: Base64.url(point[33..<65]))
    }

    /// 0x04 || x || y from a JWK's coordinates, read as WebCrypto's JWK import reads them: strict
    /// base64url (no padding, nothing outside its alphabet), exactly 32 bytes each.
    static func point(_ jwk: JWK) throws -> Data {
        guard same(jwk.kty, "EC"), same(jwk.crv, "P-256"), let xs = jwk.x, let ys = jwk.y,
              let x = Base64.strictURL(xs), let y = Base64.strictURL(ys) else { throw DMCryptoError.badKey }
        guard x.count == 32, y.count == 32 else { throw DMCryptoError.badKey }
        return Data([4]) + x + y
    }

    /// importPublic: {kty, crv, x, y} only; the point must be on P-256.
    static func importPublic(_ jwk: JWK) throws -> P256.KeyAgreement.PublicKey {
        do {
            return try P256.KeyAgreement.PublicKey(x963Representation: point(jwk))
        } catch {
            throw DMCryptoError.badKey
        }
    }

    /// importPrivate, as WebCrypto imports the whole JWK for deriving, extractable: `d`, the JWK's
    /// own x and y its public point (WebCrypto refuses a pair that doesn't belong together), and
    /// nothing in it that WebCrypto would refuse (`ext` false, `key_ops` without both derive
    /// usages, a `use` other than "enc").
    static func importPrivate(_ jwk: JWK) throws -> P256.KeyAgreement.PrivateKey {
        if jwk.ext == false || jwk.refusedOnImport { throw DMCryptoError.badKey }
        if let ops = jwk.key_ops, !(ops.contains { same($0, "deriveKey") } && ops.contains { same($0, "deriveBits") }) { throw DMCryptoError.badKey }
        if let use = jwk.use, !same(use, "enc") { throw DMCryptoError.badKey }
        guard let ds = jwk.d, let d = Base64.strictURL(ds), d.count == 32,
              let key = try? P256.KeyAgreement.PrivateKey(rawRepresentation: d) else { throw DMCryptoError.badKey }
        guard key.publicKey.x963Representation == (try point(jwk)) else { throw DMCryptoError.badKey }
        return key
    }

    static func importRawPublic(_ raw: Data) throws -> P256.KeyAgreement.PublicKey {
        do {
            return try P256.KeyAgreement.PublicKey(x963Representation: raw)
        } catch {
            throw DMCryptoError.badKey
        }
    }

    /// A key's id: base64url of SHA-256 over its point's coordinates (x, y), the same however the
    /// JWK is written. Throws for a JWK without both.
    static func keyId(_ jwk: JWK) throws -> String {
        guard let x = jwk.x, let y = jwk.y, !x.isEmpty, !y.isEmpty else { throw DMCryptoError.badKey }
        return Base64.url(Bytes.sha256(try Base64.fromURL(x), try Base64.fromURL(y)))
    }

    /// A public key as the server stores it: base64 of the JWK's JSON {kty, crv, x, y}.
    static func toWire(_ jwk: JWK) -> String {
        Base64.encode(jwk.wireText.utf8)
    }

    /// The JWK in a key as the server hands it out, if it is an EC P-256 key with coordinates. Read
    /// as JSON.parse reads it (a member given twice is its last), so the phone and the desktop
    /// always see the same key in the same text.
    static func parseWire(_ wire: String) -> JWK? {
        guard let json = try? Base64.decode(wire),
              // atob gives one character per byte; JSON.parse reads them as Latin-1 text.
              let text = String(data: json, encoding: .isoLatin1),
              case .object(let members)? = try? JSJSON.parse(text) else { return nil }
        func member(_ name: String) -> String? {
            if case .string(let value)? = members.last(where: { same($0.0, name) })?.1 { return value }
            return nil
        }
        guard same(member("kty"), "EC"), same(member("crv"), "P-256"), let x = member("x"), let y = member("y") else { return nil }
        return JWK(crv: "P-256", kty: "EC", x: x, y: y)
    }

    /// A key's id from its wire form; nil if it isn't one.
    static func wireKeyId(_ wire: String) -> String? {
        parseWire(wire).flatMap { try? keyId($0) }
    }

    static func ecdh(_ privateKey: P256.KeyAgreement.PrivateKey, _ publicKey: P256.KeyAgreement.PublicKey) throws -> Data {
        try privateKey.sharedSecretFromKeyAgreement(with: publicKey).withUnsafeBytes { Data($0) }
    }

    /// Whether a stored pair's private half belongs to its public half: an agreement with a
    /// temporary key comes out the same from either side only if it does.
    static func pairMatches(_ pair: KeyPairJWK) -> Bool {
        guard let mine = try? importPrivate(pair.privateKey), let theirs = try? importPublic(pair.publicKey) else { return false }
        let temporary = P256.KeyAgreement.PrivateKey()
        guard let a = try? ecdh(mine, temporary.publicKey), let b = try? ecdh(temporary, theirs) else { return false }
        return a == b
    }
}

// MARK: - Signatures

enum Signing {
    /// An ECDSA P-256 / SHA-256 signature, base64 of r || s.
    static func sign(_ key: P256.Signing.PrivateKey, _ data: Data) throws -> String {
        Base64.encode(try key.signature(for: data).rawRepresentation)
    }

    /// False for anything that isn't a valid signature by that key, never a throw.
    static func verify(_ publicKey: JWK, _ signature: String, _ data: Data) -> Bool {
        guard let point = try? Keys.point(publicKey),
              let key = try? P256.Signing.PublicKey(x963Representation: point),
              let raw = try? Base64.decode(signature),
              let sig = try? P256.Signing.ECDSASignature(rawRepresentation: raw) else { return false }
        return key.isValidSignature(sig, for: data)
    }
}

// MARK: - AES-256-GCM and HKDF

enum Seal {
    static let ivBytes = 12

    /// An AES-256-GCM key from HKDF-SHA-256.
    static func hkdfKey(_ ikm: Data, salt: String, info: Data) -> SymmetricKey {
        HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: ikm), salt: Data(salt.utf8), info: info, outputByteCount: 32)
    }

    /// base64(IV || ciphertext || tag) with a random 12-byte IV.
    static func seal(_ key: SymmetricKey, _ plaintext: Data, _ associated: Data) throws -> String {
        let box = try AES.GCM.seal(plaintext, using: key, nonce: AES.GCM.Nonce(data: Bytes.random(ivBytes)), authenticating: associated)
        return Base64.encode(Data(box.nonce) + box.ciphertext + box.tag)
    }

    /// Opens what seal() made; throws when the key or the associated data differ.
    static func open(_ key: SymmetricKey, _ sealed: String, _ associated: Data) throws -> Data {
        try open(key, bytes: Base64.decode(sealed), associated)
    }

    static func open(_ key: SymmetricKey, bytes data: Data, _ associated: Data) throws -> Data {
        // WebCrypto refuses an AES key that isn't 128, 192 or 256 bits, and a ciphertext shorter
        // than its tag.
        guard [16, 24, 32].contains(key.bitCount / 8), data.count >= ivBytes + 16 else { throw DMCryptoError.notOpened }
        do {
            let iv = data.prefix(ivBytes)
            let body = data.dropFirst(ivBytes)
            let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: iv), ciphertext: body.dropLast(16), tag: body.suffix(16))
            return try AES.GCM.open(box, using: key, authenticating: associated)
        } catch {
            throw DMCryptoError.notOpened
        }
    }
}

extension SymmetricKey {
    var bytes: Data { withUnsafeBytes { Data($0) } }
}
