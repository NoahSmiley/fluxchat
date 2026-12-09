import FluxProtocol

/// Who may do what, as the server's routes decide it and the desktop offers it
/// (src/lib/memberRules.ts, ProfileCard's menu, the settings tabs). The phone offers only what the
/// server would allow, so an action never fails on a rule.
public enum MemberRules {
    public static func isAdmin(_ role: String?) -> Bool { role == "owner" || role == "admin" }

    /// Whether `me` may act on someone with role `them`: the owner on anyone else, admins on
    /// members, nobody on the owner. (Acting on yourself is up to each action.)
    public static func outranks(_ me: String?, _ them: String) -> Bool {
        me == "owner" ? them != "owner" : me == "admin" && them == "member"
    }

    /// What you may do to someone from their card or the members list.
    public struct Actions: Equatable, Sendable {
        /// Their nickname: your own, or theirs as one who outranks them.
        public var nickname = false
        /// Make them an admin (they're a member) or a member again (they're an admin).
        public var role: String?
        /// Server mute and deafen, while they're in a call.
        public var voice = false
        /// Remove them from the server.
        public var remove = false

        public var isEmpty: Bool { !nickname && role == nil && !voice && !remove }
    }

    /// `inCall`: they're in one of the server's calls (server mute shows only then, as the desktop's card offers it).
    public static func actions(on target: Member, myRole: String?, myId: String, inCall: Bool = false) -> Actions {
        let own = target.userId == myId
        let manage = !own && outranks(myRole, target.role)
        var actions = Actions()
        actions.nickname = own || manage
        if !own, isAdmin(myRole), target.role != "owner" {
            actions.role = target.role == "member" ? "admin" : "member"
        }
        actions.voice = manage && inCall
        actions.remove = manage
        return actions
    }

    /// What a role is called ("Owner"); members go unlabeled on a card.
    public static func roleLabel(_ role: String) -> String {
        switch role {
        case "owner": "Owner"
        case "admin": "Admin"
        default: "Member"
        }
    }

    /// The members list's order: the owner, then admins, then members, each by the name the
    /// server shows (ServerMembersTab.tsx).
    public static func sorted(_ members: [Member]) -> [Member] {
        let rank = ["owner": 0, "admin": 1]
        return members.sorted { a, b in
            let ra = rank[a.role] ?? 2, rb = rank[b.role] ?? 2
            if ra != rb { return ra < rb }
            return a.displayName.localizedCaseInsensitiveCompare(b.displayName) == .orderedAscending
        }
    }

    /// The members whose name, nickname or username, contains what was typed.
    public static func matching(_ members: [Member], _ query: String) -> [Member] {
        let words = query.trimmingCharacters(in: .whitespaces)
        guard !words.isEmpty else { return members }
        return members.filter {
            $0.username.localizedCaseInsensitiveContains(words) || ($0.nickname?.localizedCaseInsensitiveContains(words) ?? false)
        }
    }
}

/// What you may manage in the server, by your role there.
public struct ServerPowers: Equatable, Sendable {
    public let role: String?

    public init(role: String?) { self.role = role }

    public var isOwner: Bool { role == "owner" }
    public var isAdmin: Bool { MemberRules.isAdmin(role) }
    /// The desktop offers renaming the server to its owner only.
    public var renameServer: Bool { isOwner }
    public var threadCleanup: Bool { isAdmin }
    /// Create, edit, delete and reorder channels and categories.
    public var channels: Bool { isAdmin }
    public var emoji: Bool { isAdmin }
    public var stickers: Bool { isAdmin }
    public var auditLog: Bool { isAdmin }
    /// Everyone but the owner may leave.
    public var leave: Bool { role != nil && !isOwner }

    /// A room is managed by whoever opened it, and by admins.
    public func manages(room: Channel, myId: String) -> Bool {
        isAdmin || (room.isRoom && room.creatorId == myId)
    }
}

extension ChatStore {
    /// Your role in the community: from its members list, kept current by the gateway.
    public var myRole: String? { members[me.id]?.role ?? community?.role }

    public var powers: ServerPowers { ServerPowers(role: myRole) }

    /// Whether someone is in one of the community's calls, with what moderators did there.
    public func voiceFlags(of userId: String) -> VoiceParticipant? {
        for participants in voiceStates.values {
            if let found = participants.first(where: { $0.userId == userId }) { return found }
        }
        return nil
    }
}
