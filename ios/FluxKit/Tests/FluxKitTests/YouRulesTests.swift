import CoreGraphics
import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

@Suite struct NamingTests {
    @Test func channelNamesAreTypedTheServersWay() {
        #expect(Naming.channelName("My Channel!") == "my-channel-")
        #expect(Naming.channelName("build_logs-2") == "build_logs-2")
        #expect(Naming.channelName("café") == "caf-")
        #expect(Naming.channelProblem("  ") == "Channel name is required")
        #expect(Naming.channelProblem("Big") != nil)
        #expect(Naming.channelProblem(String(repeating: "a", count: 101)) == "Channel name must be at most 100 characters")
        #expect(Naming.channelProblem("ok-name") == nil)
    }

    @Test func nicknamesAsTheServerKeepsThem() {
        #expect(Naming.nickname("  Rae  ") == .ok("Rae"))
        #expect(Naming.nickname("   ") == .ok(nil))
        #expect(Naming.nickname("Ünïcødé ✨") == .ok("Ünïcødé ✨"))
        #expect(Naming.nickname(String(repeating: "é", count: 32)) == .ok(String(repeating: "é", count: 32)))
        #expect(Naming.nickname(String(repeating: "x", count: 33)) == .problem("Nickname must be at most 32 characters"))
        #expect(Naming.nickname("a\u{202E}b") == .problem("Nickname can't contain control characters"))
        #expect(Naming.nickname("tab\there") == .problem("Nickname can't contain control characters"))
        #expect(Naming.nickname("\u{200B}\u{3164}") == .problem("Nickname must have a visible character"))
    }

    @Test func usernamesEmojiAndStickers() {
        #expect(Naming.usernameProblem("n") == "Username must be 2-32 characters")
        #expect(Naming.usernameProblem("noah smile") == "Username can only contain letters, numbers, hyphens, and underscores")
        #expect(Naming.usernameProblem("noah_s-2") == nil)
        #expect(Naming.emojiProblem("party_blob") == nil)
        #expect(Naming.emojiProblem("party-blob") != nil)
        #expect(Naming.emojiName(fromFile: "Party Blob!.gif") == "Party_Blob_")
        #expect(Naming.stickerName("  happy   cat ") == "happy cat")
        #expect(Naming.stickerProblem("happy cat-2_x") == nil)
        #expect(Naming.stickerProblem("cat!") != nil)
        #expect(Naming.stickerProblem(String(repeating: "a", count: 31)) != nil)
    }
}

@Suite struct MemberRulesTests {
    let owner = Member(userId: "o", serverId: "s", role: "owner", username: "noah")
    let admin = Member(userId: "a", serverId: "s", role: "admin", username: "maya")
    let member = Member(userId: "m", serverId: "s", role: "member", username: "tim", nickname: "Timmy")

    @Test func theOwnerManagesEveryoneElse() {
        let onAdmin = MemberRules.actions(on: admin, myRole: "owner", myId: "o", inCall: true)
        #expect(onAdmin == MemberRules.Actions(nickname: true, role: "member", voice: true, remove: true))
        let onSelf = MemberRules.actions(on: owner, myRole: "owner", myId: "o")
        #expect(onSelf == MemberRules.Actions(nickname: true))
    }

    @Test func adminsManageMembersAndChangeRolesButNotTheOwner() {
        #expect(MemberRules.actions(on: member, myRole: "admin", myId: "a")
            == MemberRules.Actions(nickname: true, role: "admin", voice: false, remove: true))
        // Another admin: only their role (the server decides whether the 72 hours have passed).
        let other = Member(userId: "a2", serverId: "s", role: "admin", username: "kim")
        #expect(MemberRules.actions(on: other, myRole: "admin", myId: "a") == MemberRules.Actions(role: "member"))
        #expect(MemberRules.actions(on: owner, myRole: "admin", myId: "a").isEmpty)
    }

    @Test func membersSetOnlyTheirOwnNickname() {
        #expect(MemberRules.actions(on: member, myRole: "member", myId: "m") == MemberRules.Actions(nickname: true))
        #expect(MemberRules.actions(on: admin, myRole: "member", myId: "m").isEmpty)
    }

    @Test func theListGoesByRoleThenName() {
        let zed = Member(userId: "z", serverId: "s", role: "member", username: "zed")
        let amy = Member(userId: "y", serverId: "s", role: "member", username: "amy")
        #expect(MemberRules.sorted([zed, member, admin, amy, owner]).map(\.userId) == ["o", "a", "y", "m", "z"])
        #expect(MemberRules.matching([zed, member, amy], "tim").map(\.userId) == ["m"])
        #expect(MemberRules.matching([zed, member, amy], "TIMMY").map(\.userId) == ["m"])
        #expect(MemberRules.matching([zed, member, amy], " ").count == 3)
    }

    @Test func serverPowers() {
        #expect(ServerPowers(role: "owner").renameServer)
        #expect(!ServerPowers(role: "admin").renameServer)
        #expect(ServerPowers(role: "admin").channels && ServerPowers(role: "admin").auditLog)
        #expect(!ServerPowers(role: "member").channels)
        #expect(ServerPowers(role: "member").leave && !ServerPowers(role: "owner").leave)
        let room = Channel(id: "r", serverId: "s", name: "Den", type: .voice, isRoom: true)
        var mine = room
        mine.creatorId = "m"
        #expect(ServerPowers(role: "member").manages(room: mine, myId: "m"))
        #expect(!ServerPowers(role: "member").manages(room: room, myId: "m"))
    }
}

@Suite struct CropGeometryTests {
    @Test func startsCoveringTheFrameCentered() {
        // A 1000 by 500 picture in a 300-point circle: 0.6 points a pixel, its sides hanging out.
        let crop = CropGeometry(frame: CGSize(width: 300, height: 300), image: CGSize(width: 1000, height: 500), fit: .contain)
        #expect(crop.scale == 0.6)
        #expect(crop.offset == CGPoint(x: -150, y: 0))
        #expect(crop.crop == CGRect(x: 250, y: 0, width: 500, height: 500))
        #expect(crop.minScale == 0.3)
        #expect(crop.zoom > 0)
    }

    @Test func panningKeepsTheFrameFilled() {
        var crop = CropGeometry(frame: CGSize(width: 300, height: 100), image: CGSize(width: 900, height: 600), fit: .cover)
        // Covering: 1/3 of a point a pixel, 300 by 200 points.
        #expect(crop.minScale == crop.scale)
        crop.pan(by: CGSize(width: 500, height: 500), from: crop.offset)
        #expect(crop.offset == .zero)
        crop.pan(by: CGSize(width: -900, height: -900), from: crop.offset)
        #expect(crop.offset == CGPoint(x: 0, y: -100))
        // Zoomed out it can't go: a header always fills its frame.
        crop.zoom(to: 0.01)
        #expect(crop.scale == crop.minScale)
    }

    @Test func zoomingKeepsThePointUnderTheFingers() {
        var crop = CropGeometry(frame: CGSize(width: 300, height: 300), image: CGSize(width: 600, height: 600), fit: .contain)
        let anchor = CGPoint(x: 100, y: 100)
        let pixelBefore = CGPoint(x: (anchor.x - crop.offset.x) / crop.scale, y: (anchor.y - crop.offset.y) / crop.scale)
        crop.zoom(to: crop.scale * 2, around: anchor)
        let pixelAfter = CGPoint(x: (anchor.x - crop.offset.x) / crop.scale, y: (anchor.y - crop.offset.y) / crop.scale)
        #expect(abs(pixelBefore.x - pixelAfter.x) < 0.001 && abs(pixelBefore.y - pixelAfter.y) < 0.001)
        crop.zoom(to: 1000)
        #expect(crop.scale == crop.maxScale)
        // Zoomed out, the picture sits inside the circle and the output draws it there.
        crop.setZoom(0)
        #expect(crop.scale == 0.5)
        #expect(crop.drawRect(in: CGSize(width: 256, height: 256)) == CGRect(x: 0, y: 0, width: 256, height: 256))
    }
}

@Suite struct NotificationChoicesTests {
    let now = Date(timeIntervalSince1970: 1_800_000_000)

    @Test func mutesForAWhileOrForGood() {
        #expect(NotificationChoices.until(60, from: now) == 1_800_003_600_000)
        #expect(NotificationChoices.until(-1, from: now) == -1)
        let muted = NotificationSettings.defaults.muting(.channel("general"), until: NotificationChoices.until(15, from: now))
        #expect(muted.mutedUntil(.channel("general"), now: now) != nil)
        #expect(muted.mutedUntil(.channel("general"), now: now.addingTimeInterval(16 * 60)) == nil)
        #expect(muted.muting(.channel("general"), until: nil).mutedChannels.isEmpty)
    }

    @Test func aRowSaysWhatItDoes() {
        var settings = NotificationSettings.defaults
        #expect(NotificationChoices.summary(.channel("general"), parent: nil, in: settings, now: now) == "Default (Only @mentions)")
        settings = settings.setting(.category("projects"), level: "all")
        #expect(NotificationChoices.summary(.channel("builds"), parent: "projects", in: settings, now: now) == "Default (All messages)")
        #expect(NotificationChoices.summary(.category("projects"), parent: nil, in: settings, now: now) == "All messages")
        settings = settings.setting(.channel("builds"), level: "none")
        #expect(NotificationChoices.summary(.channel("builds"), parent: "projects", in: settings, now: now) == "Nothing")
        settings = settings.muting(.channel("builds"), until: -1)
        #expect(NotificationChoices.summary(.channel("builds"), parent: "projects", in: settings, now: now) == "Muted")
        settings = settings.setting(.channel("builds"), level: nil)
        #expect(settings.ownLevel(.channel("builds")) == nil)
        #expect(settings.mutingMentions(.category("projects"), true).mentionsMuted(.category("projects")))
        #expect(!settings.mutingMentions(.category("projects"), true).mutingMentions(.category("projects"), false)
            .mentionsMuted(.category("projects")))
    }
}

@Suite struct AuditTextTests {
    let noah = AuditActor(id: "n", username: "noah")

    func logged(_ action: String, _ type: String = "member", _ name: String? = "tim", details: String = "{}") throws -> AuditEntry {
        AuditEntry(id: 1, action: action, targetType: type, targetName: name,
                   details: try JSONDecoder().decode(JSONValue.self, from: Data(details.utf8)), createdAt: "2026-12-09T10:00:00Z", actor: noah)
    }

    func say(_ entry: AuditEntry) -> String { AuditText.sentence(AuditText.describe(entry)) }

    @Test func oneSentenceAnEntry() throws {
        #expect(say(try logged("member_role_update", details: #"{"from":"member","to":"admin"}"#)) == "noah made tim an admin")
        #expect(say(try logged("member_role_update", details: #"{"from":"admin","to":"member"}"#)) == "noah demoted tim to member")
        #expect(say(try logged("member_nickname", details: #"{"from":null,"to":"Timmy"}"#)) == "noah changed tim's nickname to Timmy")
        #expect(say(try logged("member_nickname", details: #"{"from":"Timmy","to":null}"#)) == "noah cleared tim's nickname")
        #expect(say(try logged("member_voice", details: #"{"muted":{"from":false,"to":true},"deafened":{"from":true,"to":false}}"#))
            == "noah server muted and lifted the server deafen of tim")
        #expect(say(try logged("member_move", details: #"{"from":"Lounge","to":"Den"}"#)) == "noah moved tim from Lounge to Den")
        #expect(say(try logged("channel_create", "channel", "ideas", details: #"{"parent":"projects"}"#)) == "noah created the channel ideas in projects")
        #expect(say(try logged("channel_update", "room", "Den", details: #"{"name":{"from":"Den","to":"Cave"},"bitrate":{"from":64000,"to":128000},"locked":{"from":false,"to":true}}"#))
            == "noah renamed the room Den to Cave, set its bitrate to 128 kbps and locked it")
        #expect(say(try logged("channel_delete", "category", "old", details: #"{"channels":["a","b"]}"#)) == "noah deleted the category old and the 2 channels in it")
        #expect(say(try logged("message_delete", details: #"{"channel":"pizza","inThread":true}"#)) == "noah deleted a message by tim in the thread pizza")
        #expect(say(try logged("emoji_create", "emoji", "blob")) == "noah added the emoji :blob:")
        #expect(say(try logged("server_update", "server", "flux", details: #"{"name":{"from":"flux","to":"Athion"}}"#)) == "noah renamed the server flux to Athion")
        #expect(say(try logged("server_update", "server", "flux", details: #"{"threadCleanup":{"from":true,"to":false}}"#)) == "noah turned off automatic thread cleanup")
        #expect(say(try logged("invite_create", "invite", "Keaton")) == "noah made an invite for Keaton")
        #expect(say(try logged("invite_create", "invite", nil)) == "noah made an invite")
        #expect(say(try logged("member_password_code")) == "noah made a code to reset tim's password")
        #expect(say(try logged("code_cancel", "invite", "tim", details: #"{"kind":"reset"}"#)) == "noah cancelled the password code for tim")
        #expect(say(try logged("code_cancel", "invite", nil, details: #"{"kind":"invite"}"#)) == "noah cancelled an invite")
        #expect(say(try logged("something_new")) == "noah made a change")
    }

    @Test func namesAreSetApart() throws {
        let parts = AuditText.describe(try logged("member_remove"))
        #expect(parts == [.name("noah"), .text(" removed "), .name("tim"), .text(" from the server")])
    }

    @Test func aPageDecodes() throws {
        let json = #"{"items":[{"id":7,"action":"channel_reorder","targetType":"channels","targetId":null,"targetName":null,"details":{"moved":2},"createdAt":"2026-12-09T10:00:00Z","actor":{"id":"n","username":"noah","image":null}}],"cursor":7,"hasMore":true,"actors":[{"id":"n","username":"noah","image":null}],"retentionDays":90}"#
        let page = try JSONDecoder().decode(AuditLogPage.self, from: Data(json.utf8))
        #expect(page.items.count == 1 && page.cursor == 7 && page.hasMore && page.retentionDays == 90)
        #expect(say(page.items[0]) == "noah reordered the channels")
    }
}
