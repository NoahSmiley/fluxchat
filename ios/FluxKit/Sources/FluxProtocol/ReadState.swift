import Foundation

/// Where someone has read to in a channel, kept by the server so reading on one device clears
/// the others (GET /api/me/read-states, the `read_state` event, the `ack` they send).
public struct ReadState: Codable, Sendable, Equatable {
    public let channelId: String
    public var lastReadAt: String?
    public var lastReadMessageId: String?
    /// Something newer than the read point, not from them.
    public var unread: Bool
    /// Messages since then that mention them (or @everyone, @here).
    public var mentions: Int

    public init(channelId: String, lastReadAt: String? = nil, lastReadMessageId: String? = nil, unread: Bool = false, mentions: Int = 0) {
        self.channelId = channelId
        self.lastReadAt = lastReadAt
        self.lastReadMessageId = lastReadMessageId
        self.unread = unread
        self.mentions = mentions
    }
}

/// Someone's notification settings, the desktop's document (src/stores/notifications), kept by
/// the server for every device: what each channel notifies about, and what is muted.
public struct NotificationSettings: Codable, Sendable, Equatable {
    /// "all", "only_mentions" or "none".
    public var defaultChannelSetting: String
    /// A channel's own: "default" (follow its category or the default), "all", "only_mentions", "none".
    public var channelSettings: [String: String]
    public var categorySettings: [String: String]
    /// Muted until (milliseconds since 1970), or -1 for good.
    public var mutedChannels: [String: Double]
    public var mutedCategories: [String: Double]
    /// Whether a muted channel's mentions are muted too.
    public var mutedMentionChannels: [String: Bool]
    public var mutedMentionCategories: [String: Bool]

    public static let defaults = NotificationSettings(
        defaultChannelSetting: "only_mentions", channelSettings: [:], categorySettings: [:],
        mutedChannels: [:], mutedCategories: [:], mutedMentionChannels: [:], mutedMentionCategories: [:]
    )

    public init(defaultChannelSetting: String, channelSettings: [String: String], categorySettings: [String: String],
                mutedChannels: [String: Double], mutedCategories: [String: Double],
                mutedMentionChannels: [String: Bool], mutedMentionCategories: [String: Bool]) {
        self.defaultChannelSetting = defaultChannelSetting
        self.channelSettings = channelSettings
        self.categorySettings = categorySettings
        self.mutedChannels = mutedChannels
        self.mutedCategories = mutedCategories
        self.mutedMentionChannels = mutedMentionChannels
        self.mutedMentionCategories = mutedMentionCategories
    }

    /// Muted now: for good, or until a time still to come.
    public func isMuted(channel: String, category: String?, now: Date = Date()) -> Bool {
        func active(_ until: Double?) -> Bool { until.map { $0 == -1 || $0 > now.timeIntervalSince1970 * 1000 } ?? false }
        return active(mutedChannels[channel]) || active(category.flatMap { mutedCategories[$0] })
    }

    /// What a channel notifies about once its own "default" is followed through its category.
    public func level(channel: String, category: String?) -> String {
        if let own = channelSettings[channel], own != "default" { return own }
        if let category, let inherited = categorySettings[category], inherited != "default" { return inherited }
        return defaultChannelSetting
    }
}

/// The settings as the server answers them: `stored` is false until a device has saved any.
public struct StoredNotificationSettings: Decodable, Sendable, Equatable {
    public let settings: NotificationSettings
    public let stored: Bool

    public init(settings: NotificationSettings, stored: Bool) {
        self.settings = settings
        self.stored = stored
    }
}
