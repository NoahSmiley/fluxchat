import FluxChat
import FluxProtocol
import SwiftUI

/// Someone's card in a sheet, opened by a tap on their face anywhere, with what you can do:
/// Message them (on your own, Edit profile), and below it what the server lets you do to them.
struct ProfileSheet: View {
    let userId: String
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(Navigator.self) private var nav: Navigator?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                ProfileCard(userId: userId, surface: Theme.bgTertiary)
                buttons
                PersonActionRows(userId: userId)
            }
            .padding(.bottom, 20)
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(Theme.bgTertiary)
        .youActions()
        .presentationDetents([.medium, .large])
        .presentationBackground(Theme.bgTertiary)
        .presentationCornerRadius(Theme.radiusLarge)
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("profile-sheet")
    }

    private var buttons: some View {
        HStack(spacing: 8) {
            Button {
                guard let nav else { return dismiss() }
                nav.person = nil
                nav.room = nil
                // Opened from the call's stage: the room's sheet goes too.
                session.call.media.panel = nil
                Task { await messagePerson(userId, session: session, chat: chat, nav: nav) }
            } label: {
                Label { Text(userId == chat.me.id ? "Message yourself" : "Message") } icon: { IconView(icon: .messageSquare, size: 16) }
            }
            .buttonStyle(FluxButtonStyle(variant: .secondary, height: 40))
            .accessibilityIdentifier("profile-message")
            if userId == chat.me.id {
                Button {
                    nav?.person = nil
                    dismiss()
                    nav?.path = [.you]
                    YouRoute.shared.editing = true
                } label: {
                    Label { Text("Edit profile") } icon: { IconView(icon: .userPen, size: 16) }
                }
                .buttonStyle(FluxButtonStyle(variant: .secondary, height: 40))
                .accessibilityIdentifier("profile-edit")
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
    }
}

/// What you may do to someone, as rows: their nickname, their role, server mute and deafen while
/// they're in a call, and removing them, last and in red.
struct PersonActionRows: View {
    let userId: String
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(YouActions.self) private var actions

    var body: some View {
        if let member = chat.members[userId] {
            let flags = chat.voiceFlags(of: userId)
            let allowed = MemberRules.actions(on: member, myRole: chat.myRole, myId: chat.me.id, inCall: flags != nil)
            if !allowed.isEmpty {
                FormSection(userId == chat.me.id ? "Server profile" : "Manage") {
                    if allowed.nickname {
                        Button { actions.sheet = .nickname(userId) } label: {
                            FormRow(icon: .edit, "Change nickname", detail: member.nickname.map { "Now \($0)" }) { RowChevron() }
                        }
                        .buttonStyle(RowButtonStyle())
                        .accessibilityIdentifier("action-nickname")
                    }
                    if let role = allowed.role {
                        if allowed.nickname { RowDivider() }
                        Button { actions.run { try await manage.setRole(userId, to: role) } } label: {
                            FormRow(icon: .settings, role == "admin" ? "Make admin" : "Remove admin",
                                    detail: role == "admin" ? "Admins manage channels, members, emojis and stickers." : "They become a member again.")
                        }
                        .buttonStyle(RowButtonStyle())
                        .accessibilityIdentifier("action-role")
                    }
                    if allowed.voice, let flags {
                        RowDivider()
                        FormToggle(icon: .voice, label: "Server mute", detail: "Kept until you lift it, in every call here.",
                                   isOn: Binding(get: { flags.serverMuted }, set: { on in
                                       actions.run { try await manage.moderateVoice(userId, muted: on, deafened: flags.serverDeafened) }
                                   }), id: "action-mute")
                        RowDivider()
                        FormToggle(icon: .voice, label: "Server deafen", detail: "They hear nothing in calls here.",
                                   isOn: Binding(get: { flags.serverDeafened }, set: { on in
                                       actions.run { try await manage.moderateVoice(userId, muted: flags.serverMuted, deafened: on) }
                                   }), id: "action-deafen")
                    }
                    if allowed.remove {
                        RowDivider()
                        Button { actions.question = .remove(userId) } label: {
                            FormRow(icon: .signOut, "Remove from server", tone: Theme.danger)
                        }
                        .buttonStyle(RowButtonStyle())
                        .accessibilityIdentifier("action-remove")
                    }
                }
            }
        }
    }

    private var manage: Management { Management(chat: chat, service: session.api) }
}

/// Changes what the server calls someone, as the desktop's dialog does: yours, or as one who
/// outranks them theirs. Empty, or Reset nickname, goes back to the username.
struct NicknameSheet: View {
    let userId: String
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var draft = ""
    @State private var problem: String?
    @State private var saving = false
    @FocusState private var focused: Bool

    var body: some View {
        let member = chat.members[userId]
        let own = userId == chat.me.id
        let server = chat.community?.name ?? "this server"
        SheetPage(title: "Change nickname") {
            Text(own ? "Everyone in \(server) sees it instead of your username. Direct messages keep your username."
                 : "Everyone in \(server) sees it instead of \(member?.username ?? "their username").")
                .type(.sm)
                .foregroundStyle(Theme.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 16)
                .padding(.top, 16)
            VStack(alignment: .leading, spacing: 6) {
                Text("Nickname").type(.label).foregroundStyle(Theme.textMuted)
                FormField(placeholder: member?.username ?? "Nickname", text: $draft, invalid: problem != nil, id: "nickname-field", focus: $focused)
                    .submitLabel(.done)
                    .onSubmit { save(draft) }
                    .onChange(of: draft) { problem = nil }
                Text("Up to 32 characters. Leave it empty to go by the username.")
                    .type(.xs)
                    .foregroundStyle(Theme.textMuted)
            }
            .padding(.horizontal, 16)
            .padding(.top, 16)
            FormError(message: problem)
            HStack(spacing: 8) {
                if member?.nickname != nil {
                    Button("Reset nickname") { save("") }
                        .buttonStyle(FluxButtonStyle(variant: .ghost, height: 40))
                        .accessibilityIdentifier("nickname-reset")
                }
                Button(saving ? "Saving" : "Save") { save(draft) }
                    .buttonStyle(FluxButtonStyle(variant: .primary, height: 40))
                    .disabled(saving)
                    .accessibilityIdentifier("nickname-save")
            }
            .padding(.horizontal, 16)
            .padding(.top, 20)
        }
        .presentationDetents([.medium, .large])
        .onAppear {
            draft = member?.nickname ?? ""
            focused = true
        }
    }

    private func save(_ text: String) {
        guard !saving else { return }
        if case .ok(let next) = Naming.nickname(text), next == chat.members[userId]?.nickname { return dismiss() }
        saving = true
        Task {
            defer { saving = false }
            do {
                try await Management(chat: chat, service: session.api).setNickname(userId, to: text)
                dismiss()
            } catch {
                problem = (error as? ManagementError)?.message ?? "Couldn't change the nickname."
            }
        }
    }
}

/// Your status, as the desktop's picker on your card offers it.
struct StatusSheet: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicType
    @State private var problem: String?

    static let statuses: [(value: String, label: String, detail: String?)] = [
        ("online", "Online", nil),
        ("idle", "Idle", nil),
        ("dnd", "Do not disturb", "Mutes notifications"),
        ("invisible", "Invisible", "You appear offline"),
    ]

    var body: some View {
        SheetPage(title: "Status", cancel: "Done") {
            FormSection {
                ForEach(Array(Self.statuses.enumerated()), id: \.element.value) { index, status in
                    if index > 0 { RowDivider(inset: 44) }
                    ChoiceRow(label: status.label, detail: status.detail, chosen: chat.myStatus == status.value,
                              leading: AnyView(StatusDot(status: status.value)), id: "status-\(status.value)") {
                        do {
                            try Management(chat: chat, service: session.api).setStatus(status.value)
                            dismiss()
                        } catch {
                            problem = (error as? ManagementError)?.message
                        }
                    }
                }
            }
            FormError(message: problem)
        }
        // As tall as its four rows; at the larger text sizes, the whole screen.
        .presentationDetents(dynamicType > .xLarge ? [.large] : [.height(370), .large])
    }
}

/// A status's dot, or a hollow ring for invisible.
struct StatusDot: View {
    let status: String

    var body: some View {
        Group {
            if let color = Avatar.statusColor(status) {
                Circle().fill(color)
            } else {
                Circle().strokeBorder(Theme.textMuted, lineWidth: 2)
            }
        }
        .frame(width: 10, height: 10)
        .frame(width: 18)
        .accessibilityHidden(true)
    }
}
