import FluxChat
import FluxProtocol
import SwiftUI
import UIKit
import UserNotifications

/// Notifications, as the desktop's page and channel menus set them, saved on the server so every
/// device follows: what server messages notify you about, then each category and channel's own
/// level and mute. This phone's own switch is iOS's, which the page shows and opens.
struct NotificationsScreen: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var problem: String?
    @State private var allowed: UNAuthorizationStatus?
    @State private var editing: Channel?

    var body: some View {
        let settings = chat.notificationSettings
        FormPage("Notifications") {
            FormSection("Server messages",
                        footer: "\(NotificationChoices.explain(settings.defaultChannelSetting)) Channels and categories can override this.") {
                ForEach(Array(NotificationChoices.levels.enumerated()), id: \.element.value) { index, level in
                    if index > 0 { RowDivider() }
                    ChoiceRow(label: level.value == "only_mentions" ? "Mentions" : level.label,
                              chosen: settings.defaultChannelSetting == level.value, id: "server-level-\(level.value)") {
                        var next = settings
                        next.defaultChannelSetting = level.value
                        save(next)
                    }
                }
            }
            FormError(message: problem)

            FormSection("Direct messages") {
                FormRow(icon: .directMessages, "Every direct message notifies you") { RowValue("Always") }
            }

            FormSection("This phone", footer: "While you're on Do not disturb, nothing is pushed to this phone.") {
                FormRow(icon: .bell, "Push notifications", detail: pushDetail) {
                    Button("Settings") {
                        if let url = URL(string: UIApplication.openNotificationSettingsURLString) { UIApplication.shared.open(url) }
                    }
                    .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
                    .accessibilityLabel("Open notification settings")
                    .accessibilityIdentifier("push-settings")
                }
            }

            FormSection("Channels", footer: "Muted channels don't notify you or show as unread. Hold a channel anywhere for the same.") {
                let rows = chat.channelRows
                ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                    if index > 0 { RowDivider(inset: 14 + CGFloat(row.depth) * 16) }
                    Button { editing = row.channel } label: {
                        FormRow(icon: row.channel.type == .category ? .folder : .hash, row.channel.name,
                                detail: NotificationChoices.summary(NotificationTarget(row.channel), parent: row.channel.parentId, in: settings)) {
                            RowChevron()
                        }
                        .padding(.leading, CGFloat(row.depth) * 16)
                    }
                    .buttonStyle(RowButtonStyle())
                    .accessibilityIdentifier("notify-channel-\(row.channel.name)")
                }
            }
        }
        .sheet(item: $editing) { channel in ChannelNotificationsSheet(channelId: channel.id) }
        .task(id: scenePhase) { allowed = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus }
    }

    private var pushDetail: String {
        switch allowed {
        case .authorized, .provisional, .ephemeral: "On. Flux pushes what your settings here say."
        case .denied: "Off in iOS Settings: nothing reaches this phone while Flux is closed."
        case .notDetermined: "Flux asks the first time it can push to this phone."
        default: " "
        }
    }

    private func save(_ next: NotificationSettings) {
        problem = nil
        Task {
            do {
                try await Management(chat: chat, service: session.api).saveNotifications(next)
            } catch {
                problem = (error as? ManagementError)?.message
            }
        }
    }
}

/// One channel's or category's notifications, as its menu on the desktop sets them: its own
/// level or the one it follows, muting it for a while, and whether its @mentions count then.
struct ChannelNotificationsSheet: View {
    let channelId: String
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @State private var problem: String?

    var body: some View {
        if let channel = chat.channel(channelId) {
            let target = NotificationTarget(channel)
            let settings = chat.notificationSettings
            let own = settings.ownLevel(target)
            let followed = channel.type == .category ? settings.defaultChannelSetting
                : (channel.parentId.flatMap { settings.categorySettings[$0] }.flatMap { $0 == "default" ? nil : $0 } ?? settings.defaultChannelSetting)
            SheetPage(title: channel.type == .category ? channel.name : "#\(channel.name)", cancel: "Done") {
                FormSection("Notify me about") {
                    ChoiceRow(label: channel.type == .category || channel.parentId == nil ? "Default (server)" : "Default (category)",
                              detail: NotificationChoices.label(followed),
                              chosen: own == nil, id: "level-default") { save(settings.setting(target, level: nil)) }
                    ForEach(NotificationChoices.levels, id: \.value) { level in
                        RowDivider()
                        ChoiceRow(label: level.label, chosen: own == level.value, id: "level-\(level.value)") {
                            save(settings.setting(target, level: level.value))
                        }
                    }
                }
                FormSection(channel.type == .category ? "Mute category" : "Mute channel", footer: "A muted \(channel.type == .category ? "category's channels don't" : "channel doesn't") notify you or show as unread.") {
                    if let until = settings.mutedUntil(target) {
                        FormRow(icon: .bellOff, NotificationChoices.summary(target, parent: channel.parentId, in: settings)) {
                            Button("Unmute") { save(settings.muting(target, until: nil)) }
                                .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
                                .accessibilityIdentifier("unmute")
                        }
                        .id(until)
                    } else {
                        ForEach(Array(NotificationChoices.durations.enumerated()), id: \.element.minutes) { index, duration in
                            if index > 0 { RowDivider() }
                            ChoiceRow(label: duration.label, chosen: false,
                                      id: "mute-\(duration.minutes)") {
                                save(settings.muting(target, until: NotificationChoices.until(duration.minutes)))
                            }
                        }
                    }
                    RowDivider()
                    FormToggle(label: "Mute @mentions", detail: "Its @mentions don't count either.",
                               isOn: Binding(get: { settings.mentionsMuted(target) }, set: { save(chat.notificationSettings.mutingMentions(target, $0)) }),
                               id: "mute-mentions")
                }
                FormError(message: problem)
            }
            .presentationDetents([.large])
        }
    }

    private func save(_ next: NotificationSettings) {
        problem = nil
        Task {
            do {
                try await Management(chat: chat, service: session.api).saveNotifications(next)
            } catch {
                problem = (error as? ManagementError)?.message
            }
        }
    }
}
