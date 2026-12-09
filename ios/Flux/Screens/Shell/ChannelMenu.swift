import FluxChat
import FluxProtocol
import SwiftUI

/// A channel's long press: read it, mute it, or choose what it notifies about. Saved on the
/// server, so every device follows.
struct ChannelMenu: View {
    let channel: Channel
    @Environment(ChatStore.self) private var chat

    /// What a channel notifies about, as the desktop names the choices.
    static let levels: [(value: String, label: String)] = [
        ("all", "All messages"), ("only_mentions", "Only @mentions"), ("none", "Nothing"),
    ]

    var body: some View {
        if chat.readState(channel.id).unread || chat.readState(channel.id).mentions > 0 {
            Button { chat.markRead(channel.id) } label: { Label { Text("Mark as read") } icon: { Image(Icon.check.rawValue) } }
        }
        let settings = chat.notificationSettings
        // For a while or for good, and its @mentions (You, Actions.swift).
        MuteMenu(channel: channel)
        Picker(selection: Binding(
            get: { settings.channelSettings[channel.id] ?? "default" },
            set: { value in
                var next = settings
                next.channelSettings[channel.id] = value == "default" ? nil : value
                Task { await chat.setNotificationSettings(next) }
            }
        )) {
            Text(channel.parentId == nil ? "Default (server)" : "Default (category)").tag("default")
            ForEach(Self.levels, id: \.value) { Text($0.label).tag($0.value) }
        } label: {
            Label { Text("Notification settings") } icon: { Image(Icon.bell.rawValue) }
        }
        .pickerStyle(.menu)
        // Edit and delete, for those who may.
        ChannelManageItems(channel: channel)
    }
}

/// An 11px uppercase label over a section, as the sidebar's "Channels".
struct SectionLabel: View {
    let title: String

    var body: some View {
        Text(title)
            .type(.label)
            .foregroundStyle(Theme.textMuted)
            .frame(maxWidth: .infinity, minHeight: 30, alignment: .leading)
            .padding(.horizontal, 16)
            .accessibilityAddTraits(.isHeader)
    }
}

extension ChatStore {
    /// The room each person is in, by name.
    var roomNames: [String: String] {
        var names: [String: String] = [:]
        for (channelId, participants) in voiceStates {
            guard let room = channel(channelId) else { continue }
            for person in participants { names[person.userId] = room.name }
        }
        return names
    }
}
