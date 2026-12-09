import FluxChat
import FluxDM
import FluxProtocol
import SwiftUI

/// The Messages tab: your notes to yourself first, then each conversation by its newest message,
/// with that message as this phone decrypted it, when it came, and how many are unread. New
/// message starts one with someone from the community (docs/E2EE.md, "Direct messages").
struct MessagesScreen: View {
    @Environment(Session.self) private var session
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav
    @State private var composing = false
    @State private var unlocking = false
    @State private var opening = false

    private var dms: DMStore { session.dms }
    private var keys: DMKeysModel { session.keys }

    var body: some View {
        VStack(spacing: 0) {
            header
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if keys.mode == .locked {
                        LockedCard { unlocking = true }
                            .padding(.horizontal, Metrics.edge)
                            .padding(.top, 12)
                            .padding(.bottom, 4)
                    }
                    notesRow
                    ForEach(dms.ordered.filter { !dms.isNotes($0) }) { dm in
                        Button { nav.openDM(dm.id) } label: { row(dm) }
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
        .sheet(isPresented: $unlocking) { PasswordSheet(kind: .unlock) }
        .task { await dms.load() }
        .onChange(of: keys.keysVersion) { Task { await dms.previewAgain() } }
    }

    private var header: some View {
        HStack(spacing: 0) {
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
        }
        .padding(.leading, 16)
        .padding(.trailing, 6)
        .frame(height: Metrics.headerHeight)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }

    /// Your notes, pinned first, before they exist too: opening them makes them.
    private var notesRow: some View {
        let notes = dms.conversations.first(where: dms.isNotes)
        return Button {
            if let notes { nav.openDM(notes.id) } else { Task { await open(session.me.id) } }
        } label: {
            DMRow(name: chat.name(of: session.me.id), image: chat.image(of: session.me.id), status: nil,
                  line: notes.flatMap { dms.previews[$0.id] }.map { previewText($0, notes: true) } ?? "Notes to yourself",
                  tag: "You", time: notes.flatMap { dms.previews[$0.id] }.flatMap { when($0.createdAt) }, unread: 0)
        }
        .buttonStyle(RowButtonStyle())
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

    private var empty: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("No direct messages yet")
                .type(.md, .medium)
                .foregroundStyle(Theme.textPrimary)
            Text("They're end-to-end encrypted: only the two of you can read them, on the computers and phones you use Flux on.")
                .type(.sm)
                .foregroundStyle(Theme.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Button("New message") { composing = true }
                .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
                .padding(.top, 4)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// The newest message as a line: its text without marks, yours said so.
    private func previewText(_ preview: DMPreview, notes: Bool) -> String {
        // Locked, the card above says why: the row says only what opens it.
        if preview.text == DMText.keyUnavailable { return "Encrypted message. Unlock to read it." }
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
        nav.openDM(dm.id)
    }
}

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
        .padding(.horizontal, Metrics.edge)
        .padding(.vertical, 10)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(unread > 0 ? "\(name), \(unread) unread, \(line)" : "\(name), \(line)")
    }
}

/// While this phone can't open the account's keys: the password opens them.
struct LockedCard: View {
    let unlock: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            IconView(icon: .lock, size: 18)
                .foregroundStyle(Theme.textSecondary)
                .padding(.top, 1)
            VStack(alignment: .leading, spacing: 6) {
                Text("Enter your password to unlock your messages")
                    .type(.md, .medium)
                    .foregroundStyle(Theme.textPrimary)
                Text("Your Athion password. Until this phone is unlocked, you can't read or send messages here.")
                    .type(.sm)
                    .foregroundStyle(Theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                Button("Unlock", action: unlock)
                    .buttonStyle(FluxButtonStyle(variant: .primary, height: 32, fullWidth: false))
                    .padding(.top, 4)
                    .accessibilityIdentifier("unlock-open")
            }
            Spacer(minLength: 0)
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: Theme.radius).fill(Theme.bgTertiary))
        .overlay(RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border))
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
            TextField("", text: $query, prompt: Text("Find someone").foregroundStyle(Theme.textMuted))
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
                        Text("Nobody by that name.")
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
