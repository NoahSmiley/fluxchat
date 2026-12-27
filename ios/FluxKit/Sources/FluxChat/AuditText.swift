import FluxProtocol

/// The audit log's entries as plain sentences, actor first ("noah made tim an admin"), as the
/// desktop says them (src/components/settings/audit/describe.ts).
public enum AuditText {
    /// A piece of a sentence: words, or a name (a person, a channel, an emoji), set apart.
    public enum Part: Equatable, Sendable {
        case text(String)
        case name(String)

        public var string: String {
            switch self {
            case .text(let s), .name(let s): s
            }
        }
    }

    /// The action filter's choices: one kind of action, or a group of them.
    public static let filters: [(value: String, label: String, actions: [String])] = [
        ("all", "All actions", []),
        ("roles", "Role changes", ["member_role_update"]),
        ("nicknames", "Nicknames", ["member_nickname"]),
        ("removals", "Removals", ["member_remove"]),
        ("codes", "Invites and password codes", ["invite_create", "member_password_code", "code_cancel"]),
        ("moves", "Room moves", ["member_move"]),
        ("voice", "Server mutes", ["member_voice"]),
        ("channels", "Channels", ["channel_create", "channel_update", "channel_delete", "channel_reorder"]),
        ("messages", "Deleted messages", ["message_delete"]),
        ("pins", "Pins", ["message_pin", "message_unpin"]),
        ("polls", "Ended polls", ["poll_end"]),
        ("emoji", "Emoji", ["emoji_create", "emoji_delete"]),
        ("stickers", "Stickers", ["sticker_create", "sticker_update", "sticker_delete"]),
        ("soundboard", "Soundboard", ["sound_create", "sound_update", "sound_delete"]),
        ("server", "Server settings", ["server_update"]),
    ]

    private static let kinds: [String: String] = [
        "channel": "the channel", "voice_channel": "the voice channel", "category": "the category", "room": "the room",
        "thread": "the thread", "emoji": "the emoji", "sticker": "the sticker", "sound": "the sound", "server": "the server",
    ]

    public static func sentence(_ parts: [Part]) -> String { parts.map(\.string).joined() }

    public static func describe(_ entry: AuditEntry) -> [Part] {
        let actor = Part.name(entry.actor.username)
        let someone = Part.name(entry.targetName ?? "someone")
        let details = entry.details
        switch entry.action {
        case "member_role_update":
            return details["to"]?.text == "admin" ? [actor, .text(" made "), someone, .text(" an admin")]
                : [actor, .text(" demoted "), someone, .text(" to member")]
        case "member_nickname":
            if let to = details["to"]?.text { return [actor, .text(" changed "), someone, .text("'s nickname to "), .name(to)] }
            return [actor, .text(" cleared "), someone, .text("'s nickname")]
        case "member_remove":
            return [actor, .text(" removed "), someone, .text(" from the server")]
        case "invite_create":
            return entry.targetName == nil ? [actor, .text(" made an invite")] : [actor, .text(" made an invite for "), someone]
        case "member_password_code":
            return [actor, .text(" made a code to reset "), someone, .text("'s password")]
        case "code_cancel":
            let what = details["kind"]?.text == "reset" ? "password code" : "invite"
            return entry.targetName == nil ? [actor, .text(" cancelled an \(what)")] : [actor, .text(" cancelled the \(what) for "), someone]
        case "member_voice":
            func change(_ key: String, _ set: String, _ lifted: String) -> String? {
                switch details[key]?["to"] {
                case .bool(true)?: set
                case .bool(false)?: lifted
                default: nil
                }
            }
            let did = [change("muted", "server muted", "lifted the server mute of"),
                       change("deafened", "server deafened", "lifted the server deafen of")].compactMap { $0 }
            return [actor, .text(" \(did.isEmpty ? "changed the server mute of" : did.joined(separator: " and ")) "), someone]
        case "member_move":
            var parts: [Part] = [actor, .text(" moved "), someone]
            if let from = details["from"]?.text { parts += [.text(" from "), .name(from)] }
            parts.append(.text(" to "))
            parts.append(details["to"]?.text.map(Part.name) ?? .text("another room"))
            return parts
        case "channel_create":
            var parts = [actor, .text(" created ")] + target(entry)
            if let parent = details["parent"]?.text { parts += [.text(" in "), .name(parent)] }
            return parts
        case "channel_update", "sound_update", "sticker_update":
            let clauses = editClauses(entry)
            return clauses.isEmpty ? [actor, .text(" edited ")] + target(entry) : [actor, .text(" ")] + joined(clauses)
        case "channel_delete":
            let taken = details["channels"]?.array?.count ?? 0
            let along: [Part] = taken == 0 ? [] : [.text(taken == 1 ? " and the channel in it" : " and the \(taken) channels in it")]
            return [actor, .text(" deleted ")] + target(entry) + along + inChannel(entry)
        case "channel_reorder":
            return [actor, .text(" reordered the channels")]
        case "message_delete":
            return [actor, .text(" deleted a message by "), someone] + inChannel(entry)
        case "message_pin":
            return [actor, .text(" pinned a message by "), someone] + inChannel(entry)
        case "message_unpin":
            return [actor, .text(" unpinned a message by "), someone] + inChannel(entry)
        case "poll_end":
            return [actor, .text(" ended a poll by "), someone] + inChannel(entry)
        case "emoji_create", "sticker_create", "sound_create":
            return [actor, .text(" added ")] + target(entry)
        case "emoji_delete", "sticker_delete", "sound_delete":
            return [actor, .text(" deleted ")] + target(entry)
        case "server_update":
            if let name = change(details, "name"), let from = name.from.text, let to = name.to.text {
                return [actor, .text(" renamed the server "), .name(from), .text(" to "), .name(to)]
            }
            if let cleanup = change(details, "threadCleanup"), case .bool(let on) = cleanup.to {
                return [actor, .text(on ? " turned on" : " turned off"), .text(" automatic thread cleanup")]
            }
            return [actor, .text(" changed the server's settings")]
        default:
            // An action from a newer server than this app.
            return [actor, .text(" made a change")]
        }
    }

    // MARK: Parts

    private struct Clause {
        let full: [Part]
        let short: [Part]
    }

    private static func change(_ details: JSONValue, _ key: String) -> (from: JSONValue, to: JSONValue)? {
        guard case .object(let pair)? = details[key], let to = pair["to"] else { return nil }
        return (pair["from"] ?? .null, to)
    }

    /// A name as the app shows it: emoji between colons.
    private static func shown(_ entry: AuditEntry, _ name: String) -> Part {
        .name(entry.targetType == "emoji" ? ":\(name):" : name)
    }

    /// "the channel general", or just the name for a kind this app doesn't know.
    private static func target(_ entry: AuditEntry) -> [Part] {
        let name = shown(entry, entry.targetName ?? "")
        guard let kind = kinds[entry.targetType] else { return [name] }
        return [.text("\(kind) "), name]
    }

    private static func editClauses(_ entry: AuditEntry) -> [Clause] {
        let subject = target(entry)
        let details = entry.details
        var clauses: [Clause] = []
        if let name = change(details, "name"), let to = name.to.text {
            clauses.append(Clause(full: [.text("renamed ")] + subject + [.text(" to "), shown(entry, to)],
                                  short: [.text("renamed it to "), shown(entry, to)]))
        }
        if let bitrate = change(details, "bitrate"), case .number(let bps) = bitrate.to, bps != 0 {
            let kbps = "\(Int((bps / 1000).rounded())) kbps"
            clauses.append(Clause(full: [.text("set the bitrate of ")] + subject + [.text(" to \(kbps)")],
                                  short: [.text("set its bitrate to \(kbps)")]))
        }
        if let locked = change(details, "locked"), case .bool(let on) = locked.to {
            let verb = on ? "locked" : "unlocked"
            clauses.append(Clause(full: [.text("\(verb) ")] + subject, short: [.text("\(verb) it")]))
        }
        if let volume = change(details, "volume"), case .number(let level) = volume.to {
            let percent = "\(Int((level * 100).rounded()))%"
            clauses.append(Clause(full: [.text("set the volume of ")] + subject + [.text(" to \(percent)")],
                                  short: [.text("set its volume to \(percent)")]))
        }
        if let emoji = change(details, "emoji") {
            if let to = emoji.to.text {
                clauses.append(Clause(full: [.text("set the emoji of ")] + subject + [.text(" to \(to)")],
                                      short: [.text("set its emoji to \(to)")]))
            } else {
                clauses.append(Clause(full: [.text("removed the emoji of ")] + subject, short: [.text("removed its emoji")]))
            }
        }
        return clauses
    }

    /// "a", "a and b", "a, b and c".
    private static func joined(_ clauses: [Clause]) -> [Part] {
        clauses.enumerated().flatMap { index, clause -> [Part] in
            if index == 0 { return clause.full }
            return [.text(index == clauses.count - 1 ? " and " : ", ")] + clause.short
        }
    }

    /// "in general", or "in the thread pizza plans".
    private static func inChannel(_ entry: AuditEntry) -> [Part] {
        guard let channel = entry.details["channel"]?.text else { return [] }
        let inThread = entry.details["inThread"].map { $0 == .bool(true) } ?? false
        return [.text(inThread ? " in the thread " : " in "), .name(channel)]
    }
}

extension JSONValue {
    public subscript(key: String) -> JSONValue? {
        if case .object(let object) = self { return object[key] }
        return nil
    }

    /// A string that isn't empty.
    public var text: String? {
        if case .string(let s) = self, !s.isEmpty { return s }
        return nil
    }

    public var array: [JSONValue]? {
        if case .array(let a) = self { return a }
        return nil
    }
}
