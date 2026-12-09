import Foundation

/// A link's embed, as the server unfurls it (crates/server/src/embeds/model.rs). Everything but the
/// link and its kind is optional.
public struct Embed: Codable, Sendable, Equatable {
    public enum Kind: String, Codable, Sendable {
        case link, article, image, video, gifv, rich

        public init(from decoder: Decoder) throws {
            self = Kind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .link
        }
    }

    public struct Media: Codable, Sendable, Equatable {
        /// The server's media proxy id; without one there is nothing to show.
        public let id: String
        public let url: String
        public let width: Int?
        public let height: Int?
        public let contentType: String?

        public init(id: String, url: String, width: Int? = nil, height: Int? = nil, contentType: String? = nil) {
            self.id = id
            self.url = url
            self.width = width
            self.height = height
            self.contentType = contentType
        }

        private enum CodingKeys: String, CodingKey { case id, url, width, height, contentType }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
            url = try c.decode(String.self, forKey: .url)
            width = try c.decodeIfPresent(Int.self, forKey: .width)
            height = try c.decodeIfPresent(Int.self, forKey: .height)
            contentType = try c.decodeIfPresent(String.self, forKey: .contentType)
        }
    }

    public struct Named: Codable, Sendable, Equatable {
        public let name: String
        public let url: String?
    }

    public struct Player: Codable, Sendable, Equatable {
        /// youtube, vimeo, spotify or soundcloud.
        public let kind: String
        public let src: String
        public let width: Int
        public let height: Int
    }

    public struct Field: Codable, Sendable, Equatable {
        public let name: String
        public let value: String
        public let inline: Bool?
    }

    public struct Footer: Codable, Sendable, Equatable {
        public let text: String
    }

    public let url: String
    public let kind: Kind
    public let provider: Named?
    public let author: Named?
    public let title: String?
    public let titleUrl: String?
    public let description: String?
    public let thumbnail: Media?
    public let images: [Media]?
    public let video: Media?
    public let player: Player?
    public let fields: [Field]?
    public let footer: Footer?
    public let timestamp: String?

    public init(
        url: String, kind: Kind, provider: Named? = nil, author: Named? = nil, title: String? = nil, titleUrl: String? = nil,
        description: String? = nil, thumbnail: Media? = nil, images: [Media]? = nil, video: Media? = nil,
        player: Player? = nil, fields: [Field]? = nil, footer: Footer? = nil, timestamp: String? = nil
    ) {
        self.url = url
        self.kind = kind
        self.provider = provider
        self.author = author
        self.title = title
        self.titleUrl = titleUrl
        self.description = description
        self.thumbnail = thumbnail
        self.images = images
        self.video = video
        self.player = player
        self.fields = fields
        self.footer = footer
        self.timestamp = timestamp
    }
}

/// Decodes an array, keeping the elements that read and dropping the rest: one embed this app
/// can't read mustn't lose the message it came with.
struct Lossy<Element: Decodable>: Decodable {
    let elements: [Element]

    init(from decoder: Decoder) throws {
        var container = try decoder.unkeyedContainer()
        var elements: [Element] = []
        while !container.isAtEnd {
            if let element = try? container.decode(Element.self) {
                elements.append(element)
            } else {
                _ = try? container.decode(JSONValue.self)
            }
        }
        self.elements = elements
    }
}

/// A community's sticker (crates/server/src/routes/stickers.rs): a picture people send whole.
public struct Sticker: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public var name: String
    public let attachmentId: String
    public let filename: String
    public let contentType: String
    public let width: Int?
    public let height: Int?
    /// Who added it, as the settings' tiles say.
    public var uploaderUsername: String?
    public var uploaderImage: String?
}

/// What `POST /api/upload` answers: the stored file, not yet part of a message.
public struct UploadedFile: Decodable, Sendable, Equatable {
    public let id: String
    public let filename: String
    public let contentType: String
    public let size: Int
    public let width: Int?
    public let height: Int?
}
