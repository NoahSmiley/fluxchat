import FluxChat
import FluxDM
import FluxProtocol
import ImageIO
import Intents
import UIKit
import UserNotifications

/// Fills in a push, which carries only ids (crates/server/src/push): fetches the message with the
/// session the app keeps in the shared Keychain and says who wrote what, and where ("maya in
/// general"), as a communication notification with their picture. When that can't be done in time
/// it says where at least ("New message in general").
final class NotificationService: UNNotificationServiceExtension, @unchecked Sendable {
    private let lock = NSLock()
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var fallback: UNNotificationContent?
    private var work: Task<Void, Never>?

    override func didReceive(_ request: UNNotificationRequest,
                             withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        let push = PushPayload(userInfo: request.content.userInfo)
        let fallback = Fill.fallback(request.content, push: push)
        lock.withLock {
            self.contentHandler = contentHandler
            self.fallback = fallback
        }
        // Notification contents are immutable copies, read by one task at a time here.
        let handed = Unchecked((service: self, original: request.content, fallback: fallback))
        work = Task {
            // Nothing of the Keychain until the app has run in this install (it clears what an
            // earlier install left there).
            let stored = InstallCheck.extensionMayRead ? Keychain.load() : nil
            let filled = await Fill.message(handed.value.original, push: push, as: stored)
            handed.value.service.finish(filled ?? handed.value.fallback)
        }
    }

    /// The system's time is nearly up (about 30 seconds): what is known goes out.
    override func serviceExtensionTimeWillExpire() {
        work?.cancel()
        finish(lock.withLock { fallback } ?? UNNotificationContent())
    }

    /// Hands the content over once.
    private func finish(_ content: UNNotificationContent) {
        let handler = lock.withLock {
            defer { contentHandler = nil }
            return contentHandler
        }
        handler?(content)
    }
}

/// Hands a value the compiler can't see is safe to another task.
private struct Unchecked<Value>: @unchecked Sendable {
    let value: Value
    init(_ value: Value) { self.value = value }
}

/// Opens a DM for its notification. The push carries ids only: the sealed message is fetched and
/// opened here, on the phone, with the DM keys the app keeps in the shared Keychain, by the same
/// rules the app reads with (FluxDM's DMKeyAccount, read only). What doesn't open says who wrote,
/// not what: the server never has the text to put in a notification.
protocol DMOpening: Sendable {
    func text(of message: DirectMessage, in conversation: DirectConversation, for me: User, api: APIClient) async -> String?
}

/// The keys the app keeps, read only: the extension never writes them, claims the session or
/// writes the key backup. A message no key here opens, or one shown in place of its text (a copy,
/// one sealed after its key was replaced), isn't put in the notification.
struct KeychainDMKeys: DMOpening {
    func text(of message: DirectMessage, in conversation: DirectConversation, for me: User, api: APIClient) async -> String? {
        let account = DMKeyAccount(userId: me.id, api: api, store: KeychainDMKeyStore(role: .reader),
                                   device: { DeviceInfo(name: "iPhone", platform: "iOS", fingerprint: nil) }, readOnly: true)
        await account.startOffline()
        let text = await account.decrypt(conversation.id, conversation.otherUser.id, SealedMessage(message))
        guard !DMText.unreadable.contains(text) else { return nil }
        let plain = Message(id: message.id, channelId: conversation.id, senderId: message.senderId, content: text, createdAt: message.createdAt)
        return NotificationText.body(of: plain)
    }
}

enum Fill {
    /// Where DMs are opened.
    static let dms: any DMOpening = KeychainDMKeys()
    /// Each request may take this long; the system allows about 30 seconds in all.
    static let timeout: TimeInterval = 10

    /// What shows if the message can't be had: where, from the names the app keeps.
    static func fallback(_ original: UNNotificationContent, push: PushPayload?) -> UNNotificationContent {
        let content = original.mutableCopy() as! UNMutableNotificationContent
        content.title = ""
        if push?.kind == .dm {
            content.body = "New direct message"
            content.categoryIdentifier = PushCategory.dm
        } else {
            content.body = NotificationText.fallback(place: push?.channelId.flatMap { SharedDirectory.load().places[$0] })
            content.categoryIdentifier = PushCategory.message
        }
        return content
    }

    /// The message or DM, filled in as `stored` (the app's sign-in) reads it; nil when it can't be
    /// fetched.
    static func message(_ original: UNNotificationContent, push: PushPayload?, as stored: Keychain.Stored?) async -> UNNotificationContent? {
        guard let push, let channelId = push.channelId, let messageId = push.messageId, let stored,
              let server = stored.server else { return nil }
        let configuration = URLSessionConfiguration.default
        configuration.timeoutIntervalForRequest = timeout
        let api = APIClient(baseURL: server, token: stored.token, session: URLSession(configuration: configuration))
        switch push.kind {
        case .message:
            guard let view = try? await api.message(id: messageId) else { return nil }
            let content = original.mutableCopy() as! UNMutableNotificationContent
            content.title = NotificationText.title(author: view.sender.username, place: view.channel.name)
            content.body = NotificationText.body(of: view.message)
            content.threadIdentifier = channelId
            content.categoryIdentifier = PushCategory.message
            note(content, sentAt: view.message.createdAt, place: view.channel.name)
            let mentioned = Replies.mentionsMe(view.message.content, username: stored.user.username)
            let sender = await person(id: view.sender.id, name: view.sender.username, image: view.sender.image, server: server)
            return await communication(content, from: sender, in: channelId, named: view.channel.name, mentioned: mentioned)
        case .dm:
            guard let conversation = try? await api.directConversations().first(where: { $0.id == channelId }) else { return nil }
            let content = original.mutableCopy() as! UNMutableNotificationContent
            let other = conversation.otherUser
            var text: String?
            if let dm = try? await api.directMessages(in: channelId).items.first(where: { $0.id == messageId }) {
                // Only theirs is told as theirs: the desktop never notifies of a message of your
                // own (src/stores/dm/events.ts), and a push for one isn't the other person's.
                guard dm.senderId == other.id else { return nil }
                text = await dms.text(of: dm, in: conversation, for: stored.user, api: api)
                note(content, sentAt: dm.createdAt, place: nil)
            }
            content.title = other.username
            content.body = text ?? "New direct message"
            content.threadIdentifier = channelId
            content.categoryIdentifier = PushCategory.dm
            let sender = await person(id: other.id, name: other.username, image: other.image, server: server)
            return await communication(content, from: sender, in: channelId, named: nil, mentioned: false)
        case .read, .badge:
            return nil
        }
    }

    /// What the app reads back when it takes notifications back: when the message was sent, and
    /// the place's name.
    private static func note(_ content: UNMutableNotificationContent, sentAt: String, place: String?) {
        var flux = content.userInfo["flux"] as? [String: Any] ?? [:]
        flux["createdAt"] = sentAt
        if let place { flux["place"] = place }
        content.userInfo["flux"] = flux
    }

    /// Someone as a notification shows them: their picture, or their initials as the app draws
    /// them without one.
    private static func person(id: String, name: String, image: String?, server: URL) async -> INPerson {
        let picture = await Avatars.picture(image, server: server)
        let avatar = (picture ?? MonogramImage.png(for: name)).map { INImage(imageData: $0) }
        return INPerson(personHandle: INPersonHandle(value: id, type: .unknown), nameComponents: nil, displayName: name,
                        image: avatar, contactIdentifier: nil, customIdentifier: id)
    }

    /// The message the notification is, as the system is told it and keeps it: who and where,
    /// never what. A donated interaction is the system's to keep (and to suggest from), so the text,
    /// a DM's opened here among them, stays in the notification alone.
    static func intent(from sender: INPerson, in conversation: String, named place: String?) -> INSendMessageIntent {
        INSendMessageIntent(
            recipients: nil, outgoingMessageType: .outgoingMessageText, content: nil,
            speakableGroupName: place.map { INSpeakableString(spokenPhrase: $0) }, conversationIdentifier: conversation,
            serviceName: nil, sender: sender, attachments: nil
        )
    }

    /// The notification as a message from `sender`, which the system shows with their picture, their
    /// name, and under it the channel's ("general", or "Mentioned you – general"); a DM is the two of
    /// them. Without the Communication Notifications entitlement it stays as it was.
    private static func communication(_ content: UNMutableNotificationContent, from sender: INPerson, in conversation: String,
                                      named place: String?, mentioned: Bool) async -> UNNotificationContent {
        let intent = intent(from: sender, in: conversation, named: place)
        if place != nil {
            // A channel is a group: everyone in the community but the sender and this person (at
            // least one more, so the system names the channel).
            let metadata = INSendMessageIntentDonationMetadata()
            metadata.mentionsCurrentUser = mentioned
            metadata.recipientCount = max(1, SharedDirectory.load().members - 2)
            intent.donationMetadata = metadata
            // A group's notification shows the group's picture, never the sender's: the sender's it is.
            intent.setImage(sender.image, forParameterNamed: \.speakableGroupName)
        }
        let interaction = INInteraction(intent: intent, response: nil)
        interaction.direction = .incoming
        do {
            try await interaction.donate()
            return try content.updating(from: intent)
        } catch {
            return content
        }
    }
}

/// Initials on the app's avatar face, as Avatar in the app draws someone without a picture: Inter
/// semibold in the secondary text color (Theme.avatarFace, Theme.textSecondary), from the app's own
/// copy of the font. The system rounds it.
enum MonogramImage {
    static func png(for name: String) -> Data? {
        let side: CGFloat = 120
        let letters = Monogram.initials(of: name)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let image = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).image { context in
            UIColor(red: 0x20 / 255, green: 0x21 / 255, blue: 0x22 / 255, alpha: 1).setFill()
            context.fill(CGRect(x: 0, y: 0, width: side, height: side))
            let text = NSAttributedString(string: letters, attributes: [
                .font: font(side * (letters.count == 2 ? 0.36 : 0.4)),
                .foregroundColor: UIColor(red: 0xA3 / 255, green: 0xA6 / 255, blue: 0xAD / 255, alpha: 1),
            ])
            let size = text.size()
            text.draw(at: CGPoint(x: (side - size.width) / 2, y: (side - size.height) / 2))
        }
        return image.pngData()
    }

    /// Inter at 600, from the app the extension is inside of; the system's semibold if it can't be had.
    private static func font(_ size: CGFloat) -> UIFont {
        _ = registerInter
        let descriptor = UIFontDescriptor(fontAttributes: [
            .name: "InterVariable",
            UIFontDescriptor.AttributeName(rawValue: kCTFontVariationAttribute as String): [0x7767_6874: 600, 0x6F70_737A: 32],
        ])
        let inter = UIFont(descriptor: descriptor, size: size)
        return inter.fontName.hasPrefix("Inter") ? inter : .systemFont(ofSize: size, weight: .semibold)
    }

    /// The extension lives in the app's PlugIns folder; the font is at the app's top.
    private static let registerInter: Void = {
        let app = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent()
        CTFontManagerRegisterFontsForURL(app.appending(path: "InterVariable.ttf") as CFURL, .process, nil)
    }()
}

/// A notification's pictures, which the extension fetches and decodes with nobody looking: only
/// the Flux server's own profile pictures (`/api/profile-images/` on the address the app signed
/// in to, as crates/server/src/profile_images.rs serves them), never through a redirect, at most
/// `maxBytes`, and only as the types the server takes, decoded straight to a small thumbnail.
enum Avatars {
    static let maxBytes = 2_000_000
    static let maxPixels = 256
    static let path = "/api/profile-images/"
    private static let types: Set<String> = ["public.png", "public.jpeg", "com.compuserve.gif", "org.webmproject.webp"]
    private static let session = URLSession(configuration: .ephemeral, delegate: NoRedirects(), delegateQueue: nil)

    static func picture(_ image: String?, server: URL) async -> Data? {
        guard let image, let url = URL(string: image), allowed(url, server: server) else { return nil }
        var request = URLRequest(url: url)
        request.timeoutInterval = Fill.timeout
        guard let (bytes, response) = try? await session.bytes(for: request), let http = response as? HTTPURLResponse,
              http.statusCode == 200, http.expectedContentLength <= Int64(maxBytes), let final = http.url,
              allowed(final, server: server) else { return nil }
        var data = Data()
        do {
            for try await byte in bytes {
                data.append(byte)
                if data.count > maxBytes { return nil }
            }
        } catch {
            return nil
        }
        return thumbnail(data)
    }

    /// The server's own address (scheme, host and port as the app signed in to it), and its
    /// profile pictures' path.
    static func allowed(_ url: URL, server: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == server.scheme?.lowercased(),
              let host = url.host()?.lowercased(), host == server.host()?.lowercased(),
              port(url) == port(server), url.user() == nil, url.password() == nil else { return false }
        let path = url.path(percentEncoded: false)
        return path.hasPrefix(Self.path) && path.count > Self.path.count && !path.split(separator: "/").contains("..")
    }

    private static func port(_ url: URL) -> Int? {
        let scheme = url.scheme?.lowercased()
        return url.port ?? (scheme == "https" ? 443 : scheme == "http" ? 80 : nil)
    }

    /// PNG of the picture at most `maxPixels` across, decoded at that size: never the whole image.
    static func thumbnail(_ data: Data) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(source) > 0, let type = CGImageSourceGetType(source) as String?, types.contains(type) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image).pngData()
    }

    private final class NoRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest) async -> URLRequest? {
            nil
        }
    }
}
