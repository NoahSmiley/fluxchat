import FluxChat
import FluxDM
import FluxProtocol
import SwiftUI

/// The Messages tab: the desktop's DM sidebar ("Conversations", its lock for end-to-end encrypted,
/// your notes first as your name with "You"), and what a phone's list adds: each conversation's
/// newest message as this phone decrypted it, when it came, and how many are unread, newest first.
/// New message starts one with someone from the community (the desktop starts one from the rail).
/// Locked, the desktop's unlock panel is at the top.
///
/// It shows wherever a shell puts it, and reads nothing of the shell's but the navigator's path:
/// a tab's root (no button before the title), pushed over Home (a back chevron, and a swipe from
/// the edge), or in a sheet (a close button). A conversation opened from it pushes onto Home's
/// stack: over this list when it is pushed there too, so back comes to it; from a sheet, the sheet
/// closes and the conversation pushes over Home.
struct MessagesScreen: View {
    enum Presentation { case root, pushed, sheet }

    /// How it is shown: pushed unless the shell says otherwise (a tab's root, a sheet).
    var presentation: Presentation = .pushed

    @Environment(Session.self) private var session
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav
    @Environment(\.dismiss) private var dismiss
    @State private var composing = false
    @State private var opening = false

    private var shown: Presentation { presentation }

    private var dms: DMStore { session.dms }
    private var keys: DMKeysModel { session.keys }

    var body: some View {
        VStack(spacing: 0) {
            header
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if keys.mode == .locked { LockedPanel(place: "list-").padding(.top, -12) }
                    sectionLabel
                    notesRow
                    ForEach(dms.ordered.filter { !dms.isNotes($0) }) { dm in
                        Button { show(dm.id) } label: { row(dm) }
                            .buttonStyle(RowButtonStyle())
                            .accessibilityIdentifier("dm-\(dm.otherUser.username)")
                    }
                    if dms.loaded, !dms.conversations.contains(where: { !dms.isNotes($0) }) {
                        empty
                    }
                }
                .padding(.bottom, 16)
            }
            .refreshable { await dms.load() }
        }
        .background(Theme.bgPrimary)
        .sheet(isPresented: $composing) {
            NewMessageSheet { userId in
                composing = false
                Task { await open(userId) }
            }
        }
        .task { await dms.load() }
        .onChange(of: keys.keysVersion) { Task { await dms.previewAgain() } }
        #if DEBUG
        .modifier(DebugPresented(root: shown == .root))
        #endif
    }

    private var header: some View {
        HStack(spacing: 0) {
            if shown == .pushed {
                BackButton { dismiss() }
                    .padding(.leading, -10)
            }
            Text("Messages")
                .type(.xl2, .semibold)
                .foregroundStyle(Theme.textPrimary)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            Button { composing = true } label: {
                IconView(icon: .newMessage, size: 20)
                    .foregroundStyle(Theme.textSecondary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("New message")
            .accessibilityIdentifier("new-message")
            if shown == .sheet {
                Button { dismiss() } label: {
                    IconView(icon: .close, size: 18)
                        .foregroundStyle(Theme.textSecondary)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close")
                .accessibilityIdentifier("messages-close")
            }
        }
        .padding(.leading, 16)
        .padding(.trailing, 6)
        .frame(height: Metrics.headerHeight)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }

    /// "Conversations", with the lock that says they are end-to-end encrypted (DMSidebar.tsx).
    private var sectionLabel: some View {
        HStack(spacing: 6) {
            Text("Conversations")
                .type(size: 11.5, leading: 14, .semibold, tracking: 0.06, uppercase: true)
                .foregroundStyle(Theme.textMuted)
            IconView(icon: .lock, size: 12)
                .foregroundStyle(Theme.textMuted)
                .accessibilityLabel("End-to-end encrypted")
        }
        .padding(.horizontal, 16)
        .padding(.top, 14)
        .padding(.bottom, 6)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    /// Your notes, pinned first, before they exist too: opening them makes them.
    private var notesRow: some View {
        let notes = dms.conversations.first(where: dms.isNotes)
        return Button {
            if let notes { show(notes.id) } else { Task { await open(session.me.id) } }
        } label: {
            DMRow(name: chat.name(of: session.me.id), image: chat.image(of: session.me.id), status: nil,
                  line: notes.flatMap { dms.previews[$0.id] }.map { previewText($0, notes: true) } ?? "",
                  tag: "You", time: notes.flatMap { dms.previews[$0.id] }.flatMap { when($0.createdAt) }, unread: 0)
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityLabel("\(chat.name(of: session.me.id)), notes to yourself")
        .accessibilityIdentifier("dm-notes")
        .disabled(opening)
    }

    private func row(_ dm: DirectConversation) -> some View {
        let preview = dms.previews[dm.id]
        let person = dm.otherUser
        let status = chat.presence[person.id] ?? "offline"
        return DMRow(name: chat.members[person.id]?.username ?? person.username, image: chat.image(of: person.id) ?? person.image,
                     status: status, line: preview.map { previewText($0, notes: false) } ?? "",
                     tag: nil, time: preview.flatMap { when($0.createdAt) }, unread: dms.unread[dm.id] ?? 0)
    }

    /// The desktop's "No conversations yet. Click someone on the rail to message them.", as a phone
    /// starts one: with New message.
    private var empty: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("No conversations yet. Tap New message to message someone.")
                .type(.sm)
                .foregroundStyle(Theme.textMuted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// The newest message as a line: its text without marks, yours said so.
    private func previewText(_ preview: DMPreview, notes: Bool) -> String {
        let message = Message(id: preview.messageId, channelId: "", senderId: preview.senderId, content: preview.text, createdAt: preview.createdAt)
        let text = DMText.unreadable.contains(preview.text) ? preview.text : NotificationText.body(of: message, memberNames: chat.memberNames)
        return !notes && preview.senderId == session.me.id ? "You: \(text)" : text
    }

    /// The clock today, the day before that.
    private func when(_ createdAt: String) -> String? {
        Timestamp.parse(createdAt).map { Calendar.current.isDateInToday($0) ? Timeline.clock($0) : Timeline.dayLabel($0) }
    }

    private func open(_ userId: String) async {
        opening = true
        defer { opening = false }
        guard let dm = await dms.openConversation(with: userId) else {
            chat.report("Couldn't open the conversation. Try again.")
            return
        }
        show(dm.id)
    }

    /// The conversation, pushed onto Home's stack; from a sheet, the sheet closes first.
    private func show(_ dmChannelId: String) {
        if shown == .sheet { dismiss() }
        nav.openDM(dmChannelId)
    }
}

/// A person's Message, as the desktop's card: the conversation with them, made if it isn't yet,
/// pushed over Home (what was pushed there goes, as a notification's conversation replaces it).
@MainActor
func messagePerson(_ userId: String, session: Session, chat: ChatStore, nav: Navigator) async {
    guard let dm = await session.dms.openConversation(with: userId) else {
        chat.report("Couldn't open the conversation. Try again.")
        return
    }
    nav.path = []
    nav.openDM(dm.id)
}

#if DEBUG
/// For looking at the list as another shell shows it: `-FluxMessagesAs pushed|sheet` shows a
/// second list over the tab's, pushed onto Home's stack (`Navigator.Route.messages`) or in a
/// sheet (FluxUITests/DMTests).
private struct DebugPresented: ViewModifier {
    let root: Bool
    @Environment(Navigator.self) private var nav
    /// Once per launch: back on the tab, it stays there.
    @State private var done = false
    @State private var sheet = false

    // FluxChat has a Content of its own.
    func body(content: Self.Content) -> some View {
        content
            .sheet(isPresented: $sheet) { MessagesScreen(presentation: .sheet) }
            .task {
                guard root, !done else { return }
                done = true
                switch UserDefaults.standard.string(forKey: "FluxMessagesAs") {
                case "pushed": nav.showMessages()
                case "sheet": sheet = true
                default: break
                }
            }
    }
}
#endif

/// One conversation in the list.
private struct DMRow: View {
    let name: String
    let image: String?
    let status: String?
    let line: String
    /// "You", on your notes.
    let tag: String?
    let time: String?
    let unread: Int

    var body: some View {
        HStack(spacing: 12) {
            Avatar(name: name, url: image, size: 40, status: status)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(name)
                        .type(.md, unread > 0 ? .semibold : .medium)
                        .foregroundStyle(Theme.textPrimary)
                        .lineLimit(1)
                    if let tag {
                        Text(tag)
                            .type(.xs, .medium)
                            .foregroundStyle(Theme.textMuted)
                            .padding(.horizontal, 6)
                            .frame(height: 18)
                            .background(Capsule().fill(Theme.bgTertiary))
                    }
                    Spacer(minLength: 8)
                    if let time {
                        Text(time)
                            .type(.xs)
                            .monospacedDigit()
                            .foregroundStyle(unread > 0 ? Theme.textPrimary : Theme.textMuted)
                    }
                }
                if !line.isEmpty || unread > 0 {
                HStack(spacing: 8) {
                    Text(line)
                        .type(.sm)
                        .foregroundStyle(unread > 0 ? Theme.textPrimary : Theme.textSecondary)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    if unread > 0 { Badge(count: unread, tone: .mention) }
                }
                }
            }
        }
        .padding(.horizontal, Metrics.edge)
        .padding(.vertical, 10)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(unread > 0 ? "\(name), \(unread) unread, \(line)" : "\(name), \(line)")
    }
}

/// Picking someone to write to: the community's people, by name.
struct NewMessageSheet: View {
    let pick: (String) -> Void
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    private var people: [Member] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return chat.members.values
            .filter { $0.userId != session.me.id && (needle.isEmpty || $0.username.lowercased().contains(needle)) }
            .sorted { $0.username.lowercased() < $1.username.lowercased() }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("New message")
                    .type(.lg, .semibold)
                    .foregroundStyle(Theme.textPrimary)
                Spacer()
                Button("Cancel") { dismiss() }
                    .buttonStyle(FluxButtonStyle(variant: .ghost, height: 32, fullWidth: false))
            }
            .padding(.leading, 16)
            .padding(.trailing, 8)
            .padding(.top, 12)
            TextField("", text: $query, prompt: Text("Search").foregroundStyle(Theme.textMuted))
                .type(.md)
                .foregroundStyle(Theme.textPrimary)
                .tint(Theme.accent)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .padding(.horizontal, 12)
                .frame(height: 40)
                .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.border))
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .accessibilityIdentifier("new-message-find")
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(people, id: \.userId) { member in
                        Button { pick(member.userId) } label: {
                            HStack(spacing: 12) {
                                Avatar(name: member.username, url: member.image, size: 32, status: chat.presence[member.userId], surface: Theme.bgSecondary)
                                Text(member.username)
                                    .type(.md, .medium)
                                    .foregroundStyle(Theme.textPrimary)
                                Spacer(minLength: 0)
                            }
                            .padding(.horizontal, 16)
                            .frame(height: 48)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(RowButtonStyle())
                        .accessibilityIdentifier("pick-\(member.username)")
                    }
                    if people.isEmpty {
                        Text("Nobody matches")
                            .type(.sm)
                            .foregroundStyle(Theme.textMuted)
                            .padding(16)
                    }
                }
            }
        }
        .background(Theme.bgSecondary)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }
}
