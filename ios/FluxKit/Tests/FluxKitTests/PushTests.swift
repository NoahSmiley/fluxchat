import Foundation
import Testing
@testable import FluxChat
@testable import FluxProtocol

/// Pushes as the server sends them (the contract fixtures its test writes), and what a
/// notification says of a message.
@Suite struct PushTests {
    @Test func thePushesTheServerSendsRead() throws {
        let message = try #require(PushPayload(json: ContractTests.data("push-message")))
        #expect(message.kind == .message)
        #expect(message.channelId == "00000000-0000-4000-8000-000000000004")
        #expect(message.messageId == "00000000-0000-4000-8000-000000000022")
        #expect(message.badge == 3)

        let dm = try #require(PushPayload(json: ContractTests.data("push-dm")))
        #expect(dm.kind == .dm && dm.messageId != nil && dm.badge == 4)

        // Reading elsewhere: where, up to when, and the new count; nothing to show.
        let read = try #require(PushPayload(json: ContractTests.data("push-read")))
        #expect(read.kind == .read)
        #expect(read.channelId == message.channelId)
        #expect(read.lastReadAt == "2026-12-07T12:00:16.000000+00:00")
        #expect(read.badge == 2)
        let raw = try JSONSerialization.jsonObject(with: ContractTests.data("push-read")) as? [String: Any]
        let aps = try #require(raw?["aps"] as? [String: Any])
        #expect(aps["alert"] == nil && aps["content-available"] as? Int == 1)
    }

    @Test func aDeliveredNotificationsUserInfoReads() throws {
        let object = try JSONSerialization.jsonObject(with: ContractTests.data("push-message"))
        let userInfo = try #require(object as? [AnyHashable: Any])
        #expect(PushPayload(userInfo: userInfo) == PushPayload(json: try ContractTests.data("push-message")))
        // Not the server's, or a kind this app doesn't know: not read at all.
        #expect(PushPayload(userInfo: ["aps": ["alert": "hi"]]) == nil)
        #expect(PushPayload(userInfo: ["flux": ["kind": "later"]]) == nil)
        #expect(PushPayload(userInfo: ["flux": ["kind": "badge"], "aps": ["badge": 0]])?.badge == 0)
    }

    @Test func theAnswersTheNotificationsReadDecode() throws {
        let decoder = JSONDecoder()
        let one = try decoder.decode(MessageView.self, from: ContractTests.data("rest-message"))
        #expect(one.channel.name == "general")
        #expect(one.sender.username == "maya")
        #expect(one.message.content == "First light on the new build, edited")
        #expect(try decoder.decode([String: Int].self, from: ContractTests.data("rest-badge")) == ["badge": 2])
        let conversations = try decoder.decode([DirectConversation].self, from: ContractTests.data("rest-dms"))
        #expect(conversations.first?.otherUser.username == "maya")
        let page = try decoder.decode(DirectMessagesPage.self, from: ContractTests.data("rest-dm-messages"))
        #expect(page.items.first?.ciphertext.isEmpty == false)
        let sent = try decoder.decode(Message.self, from: ContractTests.data("rest-send-message"))
        #expect(sent.content == "On my way")
    }

    @Test func aDeviceTokenIsLowercaseHex() {
        #expect(Data([0x00, 0xab, 0x0f, 0xff]).hexToken == "00ab0fff")
    }

    private func message(_ content: String, files: [FluxProtocol.Attachment] = [], poll: Bool = false) throws -> Message {
        var message = Message(id: "m", channelId: "c", senderId: "maya", content: content,
                              createdAt: "2026-12-07T12:00:00+00:00", attachments: files)
        if poll {
            let json = #"{"question":"Lunch?","answers":["Tacos","Ramen"],"multi":false,"endsAt":"2026-12-07T16:00:00+00:00","ended":false,"voterCount":0}"#
            message.poll = try JSONDecoder().decode(Poll.self, from: Data(json.utf8))
        }
        return message
    }

    private func file(_ type: String) -> FluxProtocol.Attachment {
        Attachment(id: UUID().uuidString, uploaderId: "maya", filename: "f", contentType: type, size: 1, createdAt: "")
    }

    @Test func aNotificationSaysWhatTheDesktopsSays() throws {
        #expect(NotificationText.title(author: "maya", place: "general") == "maya in general")
        // The marks go, a spoiler is only named, lines stay lines.
        #expect(NotificationText.body(of: try message("**ship** it ||friday||")) == "ship it Spoiler")
        #expect(NotificationText.body(of: try message("one\ntwo")) == "one\ntwo")
        // A reply says what it adds.
        #expect(NotificationText.body(of: try message("> @tim: are we on?\nyes, at 8")) == "yes, at 8")
        #expect(NotificationText.body(of: try message("> tim: are we on?\nyes", files: []), memberNames: ["tim"]) == "yes")
        #expect(NotificationText.body(of: try message("<sticker:wave-1>")) == "Sticker")
        #expect(NotificationText.body(of: try message("Lunch?", poll: true)) == "Poll: Lunch?")
    }

    @Test func filesSentAloneSayWhatTheyAre() throws {
        #expect(NotificationText.body(of: try message(" ", files: [file("image/jpeg")])) == "Sent a photo")
        #expect(NotificationText.body(of: try message(" ", files: [file("image/png"), file("image/heic")])) == "Sent 2 photos")
        #expect(NotificationText.body(of: try message(" ", files: [file("video/mp4")])) == "Sent a video")
        #expect(NotificationText.body(of: try message(" ", files: [file("image/png"), file("application/pdf")])) == "Sent 2 files")
        // With text, the text.
        #expect(NotificationText.body(of: try message("look", files: [file("image/png")])) == "look")
        #expect(NotificationText.fallback(place: "general") == "New message in general")
        #expect(NotificationText.fallback(place: nil) == "New message")
    }
}
