import FluxChat
import FluxProtocol
import SwiftUI

/// The bar under the app's pages: Home, Channels, Messages (direct messages), and You.
struct TabBar: View {
    let nav: Navigator
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session

    var body: some View {
        HStack(spacing: 0) {
            item(.home, "Home") {
                FluxMark(size: 21)
            }
            item(.channels, "Channels") {
                IconView(icon: .hash, size: 20)
            }
            item(.messages, "Messages") {
                IconView(icon: .directMessages, size: 20)
            }
            item(.you, "You") {
                Avatar(name: chat.name(of: session.me.id), url: chat.image(of: session.me.id), size: 22,
                       status: chat.myStatus == "invisible" ? nil : chat.myStatus, surface: Theme.bgSecondary)
            }
        }
        .frame(height: Metrics.tabBar)
        .background(Theme.bgPrimary.ignoresSafeArea(edges: .bottom))
        .overlay(alignment: .top) { Theme.border.frame(height: 1) }
    }

    private func item<Mark: View>(_ tab: Navigator.Tab, _ label: String, count: Int = 0, @ViewBuilder mark: () -> Mark) -> some View {
        let active = nav.tab == tab
        return Button { nav.select(tab) } label: {
            VStack(spacing: 3) {
                mark()
                    .frame(height: 22)
                    .overlay(alignment: .topTrailing) {
                        if count > 0 { Badge(count: count, tone: .mention).offset(x: 16, y: -6) }
                    }
                Text(label)
                    .font(Inter.font(10, .medium))
            }
            .foregroundStyle(active ? Theme.textPrimary : Theme.textMuted)
            .opacity(active ? 1 : 0.85)
            // As Discord's bar sets them: the mark 10 under the hairline, the name's baseline on
            // the home indicator's area.
            .padding(.top, 10)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(count > 0 ? "\(label), \(count) unread" : label)
        .accessibilityAddTraits(active ? [.isSelected] : [])
        .accessibilityIdentifier("tab-\(label.lowercased())")
    }
}

/// A page's title in the page-title step over a hairline, with the back chevron before it on a
/// pushed page.
struct PageHeader: View {
    let title: String
    var back: (() -> Void)?

    var body: some View {
        HStack(spacing: 0) {
            if let back { BackButton(action: back) }
            Text(title)
                .type(.xl2, .semibold)
                .foregroundStyle(Theme.textPrimary)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
        }
        .padding(.leading, back == nil ? 16 : 4)
        .frame(height: Metrics.headerHeight)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }
}

/// The chevron back to the page under this one.
struct BackButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            IconView(icon: .chevronRight, size: 22)
                .scaleEffect(x: -1, y: 1)
                .foregroundStyle(Theme.textSecondary)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Back")
        .accessibilityIdentifier("back")
    }
}

// MARK: - Messages

/// Direct messages are end-to-end encrypted, and their keys aren't on the phone yet: the place is
/// here, said plainly, until they are.
struct MessagesScreen: View {
    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: "Messages")
            VStack(alignment: .leading, spacing: 6) {
                Text("Direct messages are on the desktop for now.")
                    .type(.md, .medium)
                    .foregroundStyle(Theme.textPrimary)
                Text("They're end-to-end encrypted, and the phone doesn't have your keys yet. Your conversations stay on the computers you use Flux on.")
                    .type(.sm)
                    .foregroundStyle(Theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            Spacer()
        }
        .background(Theme.bgPrimary)
    }
}

// MARK: - Mentions

/// The messages that mention you, newest first, as the desktop's search finds them
/// ("mentions:" you), opened from Home's @; a tap opens the message's channel over it.
struct MentionsScreen: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(Navigator.self) private var nav
    @State private var found: [Message]?
    @State private var failed = false

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: "Mentions") { nav.back() }
            Group {
                if let found, !found.isEmpty {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(found) { message in
                                Button { nav.push(message.channelId) } label: {
                                    // Each mentions you: the mention bar and tint, as in the channel.
                                    ResultRow(message: message, mentionsYou: true)
                                }
                                .buttonStyle(RowButtonStyle())
                                .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
                            }
                        }
                    }
                } else if found != nil {
                    note("Nobody has mentioned you yet.", "When someone writes @\(chat.name(of: chat.me.id)), it shows here.")
                } else if failed {
                    VStack(spacing: 12) {
                        note("Couldn't load your mentions.", nil)
                        Button("Retry") { Task { await load() } }
                            .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
                    }
                } else {
                    DelayedSpinner()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(Theme.bgPrimary)
        .task { await load() }
    }

    private func note(_ title: String, _ detail: String?) -> some View {
        VStack(spacing: 6) {
            Text(title).type(.md, .medium).foregroundStyle(Theme.textPrimary)
            if let detail { Text(detail).type(.sm).foregroundStyle(Theme.textSecondary) }
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 32)
    }

    private func load() async {
        guard let community = chat.community else { return }
        failed = false
        do {
            found = try await session.api.mentions(serverId: community.id, username: chat.name(of: chat.me.id))
        } catch {
            failed = found == nil
        }
    }
}

// MARK: - You

/// You: your face and name, your status, what channels notify you about, and signing out, as rows
/// the way the desktop's settings set them: the label on the left, the control on the right,
/// hairlines between.
struct YouScreen: View {
    @Environment(AuthModel.self) private var auth
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @State private var signingOut = false

    /// The statuses you can set, as the desktop names them.
    static let statuses: [(value: String, label: String, detail: String?)] = [
        ("online", "Online", nil),
        ("idle", "Idle", nil),
        ("dnd", "Do not disturb", nil),
        ("invisible", "Invisible", "Everyone else sees you as offline"),
    ]

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: "You")
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    profile
                    SectionLabel(title: "Status").padding(.top, 20)
                    ForEach(Self.statuses, id: \.value) { status in
                        Button { chat.setStatus(status.value) } label: {
                            SettingRow(label: status.label, detail: status.detail) {
                                if chat.myStatus == status.value {
                                    IconView(icon: .check, size: 18).foregroundStyle(Theme.accent)
                                }
                            } leading: {
                                StatusMark(status: status.value)
                            }
                        }
                        .buttonStyle(RowButtonStyle())
                        .accessibilityAddTraits(chat.myStatus == status.value ? .isSelected : [])
                    }
                    SectionLabel(title: "Notifications").padding(.top, 20)
                    Menu {
                        Picker("Channels notify you about", selection: Binding(
                            get: { chat.notificationSettings.defaultChannelSetting },
                            set: { value in
                                var next = chat.notificationSettings
                                next.defaultChannelSetting = value
                                Task { await chat.setNotificationSettings(next) }
                            }
                        )) {
                            ForEach(ChannelMenu.levels, id: \.value) { Text($0.label).tag($0.value) }
                        }
                    } label: {
                        SettingRow(label: "Channels notify you about", detail: "Unless a channel has its own setting") {
                            HStack(spacing: 4) {
                                Text(ChannelMenu.levels.first { $0.value == chat.notificationSettings.defaultChannelSetting }?.label ?? "")
                                    .type(.md)
                                    .foregroundStyle(Theme.textSecondary)
                                IconView(icon: .chevronDown, size: 14).foregroundStyle(Theme.textMuted)
                            }
                        }
                    }
                    SectionLabel(title: "App").padding(.top, 20)
                    SettingRow(label: "Version", detail: nil) {
                        Text(Self.version).type(.md).monospacedDigit().foregroundStyle(Theme.textSecondary)
                    }
                    SettingRow(label: "Voice, streams and direct messages", detail: "On the desktop for now") { EmptyView() }
                    Button {
                        signingOut = true
                    } label: {
                        HStack(spacing: 12) {
                            IconView(icon: .signOut, size: 18)
                            Text("Sign out").type(.md, .medium)
                            Spacer()
                        }
                        .foregroundStyle(Theme.danger)
                        .padding(.horizontal, 16)
                        .frame(minHeight: 46)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(RowButtonStyle())
                    .padding(.top, 20)
                    .accessibilityIdentifier("sign-out")
                }
                .padding(.bottom, 16)
            }
        }
        .background(Theme.bgPrimary)
        .alert("Sign out", isPresented: $signingOut) {
            Button("Cancel", role: .cancel) {}
            Button("Sign out", role: .destructive) { Task { await auth.signOut() } }
        } message: {
            Text("You'll need to sign in with Athion again to use Flux on this phone.")
        }
    }

    /// As your card on the desktop: your face, your name and role, your status and when you joined.
    private var profile: some View {
        let member = chat.members[session.me.id]
        return VStack(alignment: .leading, spacing: 0) {
            Avatar(name: chat.name(of: session.me.id), url: chat.image(of: session.me.id), size: 64,
                   status: chat.myStatus == "invisible" ? nil : chat.myStatus)
                .padding(.bottom, 12)
            HStack(spacing: 8) {
                Text(chat.name(of: session.me.id))
                    .type(.xl2, .semibold)
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(1)
                if let role = member?.role, role != "member" {
                    Badge(label: role == "owner" ? "Owner" : "Admin")
                }
            }
            HStack(spacing: 12) {
                HStack(spacing: 6) {
                    if let color = Avatar.statusColor(chat.myStatus) {
                        Circle().fill(color).frame(width: 8, height: 8)
                    }
                    Text(Avatar.statusLabel(chat.myStatus)).foregroundStyle(Theme.textSecondary)
                }
                if let joined = member?.joinedAt.flatMap(Timestamp.parse) {
                    Text("Joined \(joined.formatted(.dateTime.month(.abbreviated).year()))")
                        .foregroundStyle(Theme.textMuted)
                }
            }
            .type(.sm)
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.top, 20)
    }

    /// "Flux 0.1.0 (12)", from the bundle.
    static var version: String {
        let info = Bundle.main.infoDictionary
        let short = info?["CFBundleShortVersionString"] as? String ?? "?"
        let build = info?["CFBundleVersion"] as? String ?? "?"
        return "\(short) (\(build))"
    }
}

/// A presence dot for a status, or a hollow ring for invisible.
private struct StatusMark: View {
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
    }
}

/// A settings row: the label (and what it does) on the left, the control on the right, a hairline under.
struct SettingRow<Control: View, Leading: View>: View {
    let label: String
    let detail: String?
    @ViewBuilder var control: () -> Control
    @ViewBuilder var leading: () -> Leading

    init(label: String, detail: String?, @ViewBuilder control: @escaping () -> Control,
         @ViewBuilder leading: @escaping () -> Leading = { EmptyView() }) {
        self.label = label
        self.detail = detail
        self.control = control
        self.leading = leading
    }

    var body: some View {
        HStack(spacing: 12) {
            leading()
            VStack(alignment: .leading, spacing: 2) {
                Text(label).type(.md).foregroundStyle(Theme.textPrimary)
                if let detail {
                    Text(detail).type(.sm).foregroundStyle(Theme.textMuted).fixedSize(horizontal: false, vertical: true)
                }
            }
            .multilineTextAlignment(.leading)
            Spacer(minLength: 8)
            control()
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .frame(minHeight: 46)
        .contentShape(Rectangle())
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1).padding(.leading, 16) }
    }
}
