import Foundation

/// The names people type in You and server settings, held to the server's rules before they go
/// (crates/server/src/validation.rs, emojis.rs, stickers.rs), in its words, as the desktop checks
/// them (src/lib/names.ts, the settings tabs).
public enum Naming {
    // MARK: Channels

    /// A channel's name as it is typed: lowercase, anything but letters, digits, `_` and `-`
    /// becoming a dash (the desktop's `toChannelName`).
    public static func channelName(_ typed: String) -> String {
        String(typed.lowercased().map { character in
            character.unicodeScalars.count == 1 && Self.channelCharacters.contains(character.unicodeScalars.first!) ? character : "-"
        })
    }

    private static let channelCharacters = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyz0123456789_-")

    /// Why a channel name won't do, or nil.
    public static func channelProblem(_ name: String) -> String? {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty { return "Channel name is required" }
        if trimmed.utf8.count > 100 { return "Channel name must be at most 100 characters" }
        if channelName(trimmed) != trimmed {
            return "Channel name can only contain lowercase letters, numbers, hyphens, and underscores"
        }
        return nil
    }

    // MARK: The server

    public static func serverProblem(_ name: String) -> String? {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return "Server name is required" }
        if trimmed.utf8.count > 100 { return "Server name must be at most 100 characters" }
        return nil
    }

    // MARK: People

    /// Why a username won't do, or nil: 2 to 32 letters, numbers, `-` and `_`.
    public static func usernameProblem(_ name: String) -> String? {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        if !(2...32).contains(trimmed.count) { return "Username must be 2-32 characters" }
        if !trimmed.unicodeScalars.allSatisfy({ $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "-" || $0 == "_") }) {
            return "Username can only contain letters, numbers, hyphens, and underscores"
        }
        return nil
    }

    public enum NicknameCheck: Equatable, Sendable {
        /// The nickname as the server keeps it; nil goes back to the username.
        case ok(String?)
        case problem(String)
    }

    /// A nickname as the server keeps it: trimmed, empty to clear it; at most 32 characters, no
    /// control characters, and something that draws.
    public static func nickname(_ typed: String) -> NicknameCheck {
        let trimmed = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return .ok(nil) }
        if trimmed.unicodeScalars.count > 32 { return .problem("Nickname must be at most 32 characters") }
        let control = trimmed.unicodeScalars.contains { scalar in
            (0x00...0x1F).contains(scalar.value) || (0x7F...0x9F).contains(scalar.value)
                || (0x202A...0x202E).contains(scalar.value) || (0x2066...0x2069).contains(scalar.value)
        }
        if control { return .problem("Nickname can't contain control characters") }
        if trimmed.unicodeScalars.allSatisfy(drawsNothing) { return .problem("Nickname must have a visible character") }
        return .ok(trimmed)
    }

    private static let invisible: [ClosedRange<UInt32>] = [
        0x00AD...0x00AD, 0x034F...0x034F, 0x061C...0x061C, 0x115F...0x1160, 0x17B4...0x17B5, 0x180E...0x180E,
        0x200B...0x200F, 0x202A...0x202E, 0x2060...0x2064, 0x2066...0x206F, 0x3164...0x3164, 0xFEFF...0xFEFF,
        0xFFA0...0xFFA0,
    ]

    private static func drawsNothing(_ scalar: Unicode.Scalar) -> Bool {
        scalar.properties.isWhitespace || invisible.contains { $0.contains(scalar.value) }
    }

    // MARK: Emoji and stickers

    /// 1 to 32 letters, numbers and underscores, as the desktop holds them.
    public static func emojiProblem(_ name: String) -> String? {
        let ok = (1...32).contains(name.count)
            && name.unicodeScalars.allSatisfy { $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "_") }
        return ok ? nil : "Names are 1 to 32 letters, numbers and underscores"
    }

    /// An emoji name from a file's: what can't be in one becomes `_`.
    public static func emojiName(fromFile filename: String) -> String {
        let stem = (filename as NSString).deletingPathExtension
        let cleaned = String(stem.unicodeScalars.map { scalar -> Character in
            scalar.isASCII && (CharacterSet.alphanumerics.contains(scalar) || scalar == "_") ? Character(scalar) : "_"
        })
        return String(cleaned.prefix(32))
    }

    /// A sticker's name as the server keeps it: trimmed, runs of spaces made one.
    public static func stickerName(_ typed: String) -> String {
        typed.split(separator: " ", omittingEmptySubsequences: true).joined(separator: " ")
    }

    /// 1 to 30 letters, numbers, spaces, `-` and `_` (after `stickerName`).
    public static func stickerProblem(_ name: String) -> String? {
        let cleaned = stickerName(name)
        let ok = (1...30).contains(cleaned.count) && cleaned.unicodeScalars.allSatisfy { scalar in
            scalar.properties.isAlphabetic || scalar.properties.numericType != nil || scalar == " " || scalar == "_" || scalar == "-"
        }
        return ok ? nil : "Sticker names are 1 to 30 letters, numbers, spaces, - and _"
    }
}
