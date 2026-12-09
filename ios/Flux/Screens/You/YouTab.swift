import FluxChat
import FluxProtocol
import SwiftUI

/// Where You opens a page from elsewhere: your card's Edit profile.
@MainActor
@Observable
final class YouRoute {
    static let shared = YouRoute()
    var editing = false
}

/// You: your card as everyone else sees it, Edit profile and your status under it, then
/// settings in groups as iOS Settings has them (notifications, appearance, privacy), the
/// server's settings, About, and your account with signing out.
struct YouTab: View {
    @Environment(AuthModel.self) private var auth
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @State private var choosingStatus = false
    @State private var signingOut = false
    @State private var route = YouRoute.shared
    @Environment(\.dismiss) private var dismiss
    #if DEBUG
    @State private var page: DebugPage?
    @Environment(YouActions.self) private var actions
    #endif

    var body: some View {
        @Bindable var route = route
        VStack(spacing: 0) {
            // Opened over Home from your face in its top row.
            FormHeader(title: "You", back: { dismiss() })
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ProfileCard(userId: chat.me.id, surface: Theme.bgTertiary)
                        .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
                        .padding(.horizontal, 12)
                        .padding(.top, 12)
                    NavigationLink { EditProfileScreen() } label: {
                        Label { Text("Edit profile") } icon: { IconView(icon: .userPen, size: 16) }
                    }
                    .buttonStyle(FluxButtonStyle(variant: .secondary, height: 40))
                    .padding(.horizontal, 12)
                    .padding(.top, 10)
                    .accessibilityIdentifier("edit-profile")

                    FormSection {
                        Button { choosingStatus = true } label: {
                            FormRow(icon: nil, "Status") {
                                HStack(spacing: 8) {
                                    StatusDot(status: chat.myStatus)
                                    RowChevron(value: Avatar.statusLabel(chat.myStatus))
                                }
                            }
                        }
                        .buttonStyle(RowButtonStyle())
                        .accessibilityLabel("Status, \(Avatar.statusLabel(chat.myStatus))")
                        .accessibilityIdentifier("status-row")
                    }

                    FormSection("Settings") {
                        FormLink(icon: .bell, label: "Notifications", value: NotificationChoices.serverLabel(chat.notificationSettings.defaultChannelSetting),
                                 id: "settings-notifications") { NotificationsScreen() }
                        RowDivider(inset: 44)
                        FormLink(icon: .smile, label: "Appearance", id: "settings-appearance") { AppearanceScreen() }
                        RowDivider(inset: 44)
                        FormLink(icon: .lock, label: "Privacy", id: "settings-privacy") { PrivacyScreen() }
                    }

                    if let community = chat.community {
                        FormSection(community.name) {
                            FormLink(icon: .settings, label: "Server settings",
                                     detail: chat.powers.isAdmin ? "Channels, members, emojis, stickers and the audit log" : "Members, emojis and stickers",
                                     id: "server-settings") { ServerSettingsScreen() }
                        }
                    }

                    FormSection("Account") {
                        if let email = chat.me.email, !email.isEmpty {
                            FormRow(icon: nil, "Email") { RowValue(email) }
                            RowDivider()
                        }
                        FormLink(icon: nil, label: "About", value: Self.version, id: "about") { AboutScreen() }
                        RowDivider()
                        Button { signingOut = true } label: {
                            FormRow(icon: .signOut, "Sign out", tone: Theme.danger)
                        }
                        .buttonStyle(RowButtonStyle())
                        .accessibilityIdentifier("sign-out")
                    }
                }
                .padding(.bottom, 24)
            }
        }
        .background(Theme.bgPrimary)
        .navigationDestination(isPresented: $route.editing) { EditProfileScreen() }
        .sheet(isPresented: $choosingStatus) { StatusSheet() }
        .alert("Sign out", isPresented: $signingOut) {
            Button("Cancel", role: .cancel) {}
            Button("Sign out", role: .destructive) { Task { await auth.signOut() } }
        } message: {
            Text("You'll need to sign in with Athion again to use Flux on this phone.")
        }
        #if DEBUG
        .navigationDestination(item: $page) { $0.screen }
        .task { debugOpen() }
        #endif
    }

    #if DEBUG
    /// For looking at screens: `-FluxYou <page>` opens one of You's pages (status, edit,
    /// notifications, appearance, privacy, about, server, channels, members, emoji, stickers,
    /// audit), or a sheet: `create`, `category`, `channel:<name>`, `delete:<name>`,
    /// `notify:<name>`, `nickname:<username>`, `person:<username>`.
    private func debugOpen() {
        guard let which = UserDefaults.standard.string(forKey: "FluxYou") else { return }
        let parts = which.split(separator: ":", maxSplits: 1).map(String.init)
        let argument = parts.count > 1 ? parts[1] : ""
        let channel = chat.channels.first { $0.name == argument }?.id
        let person = chat.members.values.first { $0.username == argument }?.userId
        switch parts[0] {
        case "status": choosingStatus = true
        case "edit": route.editing = true
        case "create": actions.sheet = .create(parent: nil, type: .text)
        case "category": actions.sheet = .create(parent: nil, type: .category)
        case "channel": if let channel { actions.sheet = .channel(channel) }
        case "delete": if let channel { actions.sheet = .delete(channel) }
        case "notify": if let channel { actions.sheet = .notifications(channel) }
        case "nickname": if let person { actions.sheet = .nickname(person) }
        case "person": if let person { actions.sheet = .person(person) }
        default: page = DebugPage(rawValue: parts[0])
        }
    }

    enum DebugPage: String, Identifiable, Hashable {
        case notifications, appearance, privacy, about, server, channels, members, emoji, stickers, audit

        var id: String { rawValue }

        @MainActor @ViewBuilder
        var screen: some View {
            switch self {
            case .notifications: NotificationsScreen()
            case .appearance: AppearanceScreen()
            case .privacy: PrivacyScreen()
            case .about: AboutScreen()
            case .server: ServerSettingsScreen()
            case .channels: ChannelsAdminScreen()
            case .members: MembersScreen()
            case .emoji: EmojiScreen()
            case .stickers: StickersScreen()
            case .audit: AuditLogScreen()
            }
        }
    }
    #endif

    /// "0.1.0 (12)", from the bundle.
    static var version: String {
        let info = Bundle.main.infoDictionary
        return "\(info?["CFBundleShortVersionString"] as? String ?? "?") (\(info?["CFBundleVersion"] as? String ?? "?"))"
    }
}
