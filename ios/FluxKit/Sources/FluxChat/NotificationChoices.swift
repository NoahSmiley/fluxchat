import Foundation
import FluxProtocol

/// A channel or a category, as notification settings keep them apart.
public enum NotificationTarget: Hashable, Sendable {
    case channel(String)
    case category(String)

    public init(_ channel: Channel) {
        self = channel.type == .category ? .category(channel.id) : .channel(channel.id)
    }

    public var id: String {
        switch self {
        case .channel(let id), .category(let id): id
        }
    }
}

/// The choices the desktop's channel menu and Notifications page offer (ChannelSidebarMenus.tsx,
/// NotificationsTab.tsx), and the settings they make.
public enum NotificationChoices {
    /// What notifies, as the desktop names each level.
    public static let levels: [(value: String, label: String)] = [
        ("all", "All messages"), ("only_mentions", "Only @mentions"), ("none", "Nothing"),
    ]

    public static func label(_ level: String) -> String {
        levels.first { $0.value == level }?.label ?? "Default"
    }

    /// The server-wide level's name, as the desktop's Notifications page has it: "Mentions" where
    /// the channel menu says "Only @mentions".
    public static func serverLabel(_ level: String) -> String {
        level == "only_mentions" ? "Mentions" : label(level)
    }

    /// What the server-wide setting does, in the desktop's words.
    public static func explain(_ level: String) -> String {
        switch level {
        case "all": "Every message in server channels notifies you."
        case "none": "Server channel messages never notify you."
        default: "Only @everyone, @here and your @username notify you."
        }
    }

    /// Mute for a while: minutes, or -1 for good.
    public static let durations: [(minutes: Int, label: String)] = [
        (15, "15 minutes"), (60, "1 hour"), (480, "8 hours"), (1440, "24 hours"), (-1, "Until I turn it back on"),
    ]

    /// When a mute of `minutes` ends, as the settings keep it: milliseconds since 1970, or -1.
    public static func until(_ minutes: Int, from now: Date = Date()) -> Double {
        minutes < 0 ? -1 : ((now.timeIntervalSince1970 + Double(minutes) * 60) * 1000).rounded()
    }

    /// One line for a channel's or category's row: muted (until when), else its own level, else
    /// what it follows.
    public static func summary(_ target: NotificationTarget, parent: String?, in settings: NotificationSettings,
                               now: Date = Date(), calendar: Calendar = .current) -> String {
        if let until = settings.mutedUntil(target, now: now) {
            guard until != -1 else { return "Muted" }
            let end = Date(timeIntervalSince1970: until / 1000)
            let time = end.formatted(date: .omitted, time: .shortened)
            return calendar.isDate(end, inSameDayAs: now) ? "Muted until \(time)"
                : "Muted until \(end.formatted(.dateTime.weekday(.abbreviated))) \(time)"
        }
        if let own = settings.ownLevel(target) { return label(own) }
        let followed: String
        switch target {
        case .channel(let id): followed = settings.level(channel: id, category: parent)
        case .category: followed = settings.defaultChannelSetting
        }
        return "Default (\(label(followed)))"
    }
}

extension NotificationSettings {
    /// When the mute ends (-1 for good), while it holds.
    public func mutedUntil(_ target: NotificationTarget, now: Date = Date()) -> Double? {
        let until: Double?
        switch target {
        case .channel(let id): until = mutedChannels[id]
        case .category(let id): until = mutedCategories[id]
        }
        guard let until, until == -1 || until > now.timeIntervalSince1970 * 1000 else { return nil }
        return until
    }

    /// Its own level, when it has one (not following its category or the default).
    public func ownLevel(_ target: NotificationTarget) -> String? {
        let own: String?
        switch target {
        case .channel(let id): own = channelSettings[id]
        case .category(let id): own = categorySettings[id]
        }
        return own == "default" ? nil : own
    }

    public func mentionsMuted(_ target: NotificationTarget) -> Bool {
        switch target {
        case .channel(let id): mutedMentionChannels[id] == true
        case .category(let id): mutedMentionCategories[id] == true
        }
    }

    /// With its own level, or (nil) following its category or the default again.
    public func setting(_ target: NotificationTarget, level: String?) -> NotificationSettings {
        var next = self
        switch target {
        case .channel(let id): next.channelSettings[id] = level
        case .category(let id): next.categorySettings[id] = level
        }
        return next
    }

    /// Muted until `until` (milliseconds since 1970, or -1), or unmuted (nil).
    public func muting(_ target: NotificationTarget, until: Double?) -> NotificationSettings {
        var next = self
        switch target {
        case .channel(let id): next.mutedChannels[id] = until
        case .category(let id): next.mutedCategories[id] = until
        }
        return next
    }

    /// Its @mentions muted too, or not.
    public func mutingMentions(_ target: NotificationTarget, _ on: Bool) -> NotificationSettings {
        var next = self
        switch target {
        case .channel(let id): next.mutedMentionChannels[id] = on ? true : nil
        case .category(let id): next.mutedMentionCategories[id] = on ? true : nil
        }
        return next
    }
}
