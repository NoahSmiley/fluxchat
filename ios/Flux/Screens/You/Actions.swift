import FluxChat
import FluxProtocol
import SwiftUI

// What you can do to a person or a channel from anywhere it shows: a long press's menu, and the
// sheets and questions its choices open. A screen that lists people or channels installs the
// host once (`.youActions()`); its rows then take `.personActions(userId)`, or put
// `ChannelManageItems` / `MuteMenu` in their context menus.

/// The one sheet or question the actions have open, and what went wrong.
@MainActor
@Observable
final class YouActions {
    enum Sheet: Identifiable {
        case nickname(String)
        case channel(String)
        case create(parent: String?, type: ChannelKind)
        case delete(String)
        case notifications(String)
        case person(String)

        var id: String {
            switch self {
            case .nickname(let id): "nickname-\(id)"
            case .channel(let id): "channel-\(id)"
            case .create(let parent, let type): "create-\(parent ?? "")-\(type.rawValue)"
            case .delete(let id): "delete-\(id)"
            case .notifications(let id): "notifications-\(id)"
            case .person(let id): "person-\(id)"
            }
        }
    }

    enum Question: Identifiable {
        /// Remove someone from the server.
        case remove(String)
        /// Delete a room (it needs no typed name, as the desktop's room menu has it).
        case deleteRoom(String)

        var id: String {
            switch self {
            case .remove(let id): "remove-\(id)"
            case .deleteRoom(let id): "room-\(id)"
            }
        }
    }

    var sheet: Sheet?
    var question: Question?
    var problem: String?

    /// Runs a change; what went wrong shows as a plain message.
    func run(_ work: @escaping @MainActor () async throws -> Void) {
        Task { @MainActor in
            do {
                try await work()
            } catch {
                problem = (error as? ManagementError)?.message ?? error.localizedDescription
            }
        }
    }
}

extension View {
    /// Hosts the sheets and questions that person and channel actions open below it.
    func youActions() -> some View { modifier(YouActionsHost()) }

    /// A long press on someone: their card with what you may do to them.
    func personActions(_ userId: String) -> some View { modifier(PersonActionsModifier(userId: userId)) }
}

private struct YouActionsHost: ViewModifier {
    @State private var actions = YouActions()
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session

    func body(content: Self.Content) -> some View {
        @Bindable var actions = actions
        content
            .sheet(item: $actions.sheet) { sheet in
                switch sheet {
                case .nickname(let id): NicknameSheet(userId: id)
                case .channel(let id): ChannelSettingsSheet(channelId: id)
                case .create(let parent, let type): CreateChannelSheet(parentId: parent, type: type)
                case .delete(let id): DeleteChannelSheet(channelId: id)
                case .notifications(let id): ChannelNotificationsSheet(channelId: id)
                case .person(let id): ProfileSheet(userId: id)
                }
            }
            .alert(questionTitle, isPresented: Binding(get: { actions.question != nil }, set: { if !$0 { actions.question = nil } }),
                   presenting: actions.question) { question in
                Button("Cancel", role: .cancel) {}
                switch question {
                case .remove(let id):
                    Button("Remove", role: .destructive) {
                        actions.run { try await Management(chat: chat, service: session.api).remove(id) }
                    }
                case .deleteRoom(let id):
                    Button("Delete room", role: .destructive) {
                        actions.run { try await Management(chat: chat, service: session.api).deleteChannel(id) }
                    }
                }
            } message: { question in
                switch question {
                case .remove:
                    Text("They leave the server and any room they're in at once. They can only come back with a new invite, as a new account.")
                case .deleteRoom:
                    Text("Everyone in it leaves the call. This can't be undone.")
                }
            }
            .alert("That didn't work", isPresented: Binding(get: { actions.problem != nil }, set: { if !$0 { actions.problem = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(actions.problem ?? "")
            }
            .environment(actions)
    }

    private var questionTitle: String {
        switch actions.question {
        case .remove(let id)?: "Remove \(chat.displayName(of: id))"
        case .deleteRoom(let id)?: "Delete \(chat.channel(id)?.name ?? "the room")"
        case nil: ""
        }
    }
}

private struct PersonActionsModifier: ViewModifier {
    let userId: String
    @Environment(ChatStore.self) private var chat

    func body(content: Self.Content) -> some View {
        content.contextMenu {
            PersonMenu(userId: userId)
        } preview: {
            ProfileCard(userId: userId)
                .frame(width: 320)
                .environment(chat)
        }
    }
}

/// What you may do to someone, as the desktop's card offers it: Message them, their nickname,
/// make or unmake them an admin, server mute and deafen while they're in a call, and remove them,
/// last and in red. The server's rules decide each (`MemberRules`).
struct PersonMenu: View {
    let userId: String
    /// From their card itself: no "View profile".
    var onCard = false
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(YouActions.self) private var actions: YouActions?
    @Environment(Navigator.self) private var nav: Navigator?

    var body: some View {
        if !onCard {
            Button {
                // Over whatever the menu is in (a sheet: the room's, the people's), from the
                // nearest place that shows sheets; Home's when there's none.
                if let actions { actions.sheet = .person(userId) } else { nav?.person = userId }
            } label: { Label { Text("View profile") } icon: { Image(Icon.members.rawValue) } }
        }
        Button {
            showMessages()
        } label: {
            Label { Text(userId == chat.me.id ? "Message yourself" : "Message") } icon: { Image(Icon.messageSquare.rawValue) }
        }
        if let member = chat.members[userId] {
            let flags = chat.voiceFlags(of: userId)
            let allowed = MemberRules.actions(on: member, myRole: chat.myRole, myId: chat.me.id, inCall: flags != nil)
            if allowed.nickname {
                Button { actions?.sheet = .nickname(userId) } label: {
                    Label { Text("Change nickname") } icon: { Image(Icon.edit.rawValue) }
                }
            }
            if let role = allowed.role {
                Button {
                    actions?.run { try await manage.setRole(userId, to: role) }
                } label: {
                    Label { Text(role == "admin" ? "Make admin" : "Remove admin") } icon: { Image(Icon.settings.rawValue) }
                }
            }
            if allowed.voice, let flags {
                Divider()
                Toggle(isOn: Binding(get: { flags.serverMuted }, set: { on in
                    actions?.run { try await manage.moderateVoice(userId, muted: on, deafened: flags.serverDeafened) }
                })) { Text("Server mute") }
                Toggle(isOn: Binding(get: { flags.serverDeafened }, set: { on in
                    actions?.run { try await manage.moderateVoice(userId, muted: flags.serverMuted, deafened: on) }
                })) { Text("Server deafen") }
            }
            if allowed.remove {
                Divider()
                Button(role: .destructive) { actions?.question = .remove(userId) } label: {
                    Label { Text("Remove from server") } icon: { Image(Icon.signOut.rawValue) }
                }
            }
        }
    }

    private var manage: Management { Management(chat: chat, service: session.api) }

    /// The conversation with them, as the desktop's card opens it.
    private func showMessages() {
        guard let nav else { return }
        nav.person = nil
        nav.room = nil
        Task { await messagePerson(userId, session: session, chat: chat, nav: nav) }
    }
}

/// A channel's or category's management in its long-press menu, for those who may: create a
/// channel in a category, its settings, and deleting it (asked first, by its name); a room's for
/// whoever opened it and admins: rename, lock, delete. Nothing for anyone else.
struct ChannelManageItems: View {
    let channel: Channel
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(YouActions.self) private var actions: YouActions?

    var body: some View {
        let powers = chat.powers
        if channel.isRoom || channel.type == .voice {
            if powers.manages(room: channel, myId: chat.me.id) {
                Divider()
                Button { actions?.sheet = .channel(channel.id) } label: {
                    Label { Text("Room settings") } icon: { Image(Icon.settings.rawValue) }
                }
                Button {
                    // The lock's sound as you turn it, as the desktop's toggleRoomLock.
                    Sounds.shared.play(channel.isLocked ? .unlock : .lock)
                    actions?.run { try await Management(chat: chat, service: session.api).setLocked(channel.id, !channel.isLocked) }
                } label: {
                    Label { Text(channel.isLocked ? "Unlock room" : "Lock room") } icon: { Image(Icon.lock.rawValue) }
                }
                Button(role: .destructive) { actions?.question = .deleteRoom(channel.id) } label: {
                    Label { Text("Delete room") } icon: { Image(Icon.delete.rawValue) }
                }
            }
        } else if powers.channels {
            let noun = channel.type == .category ? "category" : "channel"
            Divider()
            if channel.type == .category {
                Button { actions?.sheet = .create(parent: channel.id, type: .text) } label: {
                    Label { Text("Create channel") } icon: { Image(Icon.plus.rawValue) }
                }
            }
            Button { actions?.sheet = .channel(channel.id) } label: {
                Label { Text("Edit \(noun)") } icon: { Image(Icon.settings.rawValue) }
            }
            Button(role: .destructive) { actions?.sheet = .delete(channel.id) } label: {
                Label { Text("Delete \(noun)") } icon: { Image(Icon.delete.rawValue) }
            }
        }
    }
}

/// Mute a channel or category for a while, as the desktop's menu offers it, or unmute it; and
/// whether its @mentions count while muted.
struct MuteMenu: View {
    let channel: Channel
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(YouActions.self) private var actions: YouActions?

    var body: some View {
        let target = NotificationTarget(channel)
        let settings = chat.notificationSettings
        let noun = channel.type == .category ? "category" : "channel"
        if settings.mutedUntil(target) != nil {
            Button { save(settings.muting(target, until: nil)) } label: {
                Label { Text("Unmute") } icon: { Image(Icon.bell.rawValue) }
            }
        } else {
            Menu {
                ForEach(NotificationChoices.durations, id: \.minutes) { duration in
                    Button(duration.label) { save(settings.muting(target, until: NotificationChoices.until(duration.minutes))) }
                }
            } label: {
                Label { Text("Mute \(noun)") } icon: { Image(Icon.bellOff.rawValue) }
            }
        }
        Toggle(isOn: Binding(get: { settings.mentionsMuted(target) }, set: { on in save(chat.notificationSettings.mutingMentions(target, on)) })) {
            Text("Mute @mentions")
        }
    }

    private func save(_ next: NotificationSettings) {
        let manage = Management(chat: chat, service: session.api)
        if let actions {
            actions.run { try await manage.saveNotifications(next) }
        } else {
            Task { try? await manage.saveNotifications(next) }
        }
    }
}

/// A category's long press: what it notifies about, muting it, and managing it.
struct CategoryMenu: View {
    let category: Channel
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(YouActions.self) private var actions: YouActions?

    var body: some View {
        let target = NotificationTarget(category)
        MuteMenu(channel: category)
        Picker(selection: Binding(
            get: { chat.notificationSettings.ownLevel(target) ?? "default" },
            set: { value in
                let next = chat.notificationSettings.setting(target, level: value == "default" ? nil : value)
                actions?.run { try await Management(chat: chat, service: session.api).saveNotifications(next) }
            }
        )) {
            Text("Default (server)").tag("default")
            ForEach(NotificationChoices.levels, id: \.value) { Text($0.label).tag($0.value) }
        } label: {
            Label { Text("Notification settings") } icon: { Image(Icon.bell.rawValue) }
        }
        .pickerStyle(.menu)
        ChannelManageItems(channel: category)
    }
}
