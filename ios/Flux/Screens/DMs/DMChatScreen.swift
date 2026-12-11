import FluxChat
import FluxDM
import FluxProtocol
import SwiftUI
import UIKit

/// A direct conversation, or your notes to yourself: the chat screen's own parts (the message
/// list, its rows, the composer) over the DM store, which hands them messages as this phone
/// decrypted them. What the desktop's DM view leaves out, this does too: no reactions, edits,
/// deletes, pins or files (the server can't read a DM, so it couldn't keep them), and no link
/// previews or embeds the server would have made up. Around the composer, the keys' state
/// (DMKeysGate): unlocking, a contact's key that changed, the backup's alerts.
struct DMChatScreen: View {
    let dmChannelId: String
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(Navigator.self) private var nav
    @State private var draft = ""
    /// Bumped when the draft is put in from here, so the composer's caret goes to its end.
    @State private var filled = 0
    @State private var mode = ComposerMode.writing
    @State private var acting: Message?
    /// A masked link asking before it opens (MessageGuard.tsx), from a tap on it or the menu.
    @State private var confirmingLink: URL?
    /// The menu's Open link on a masked link: it asks once the menu has gone.
    @State private var linkAfterMenu: URL?
    @State private var cache = ParseCache()
    @State private var emojiImages: [String: UIImage] = [:]
    @State private var listWidth: CGFloat = 0
    @State private var viewing: Viewing?
    @State private var comparing = false
    @State private var searching = false
    @State private var query = ""
    /// The community's stickers, all asked for before a DM shows one (docs/E2EE.md, "Links and
    /// search"): the server never learns which one a DM held.
    @State private var stickersReady = false

    private var dms: DMStore { session.dms }
    private var keys: DMKeysModel { session.keys }
    private var dm: DirectConversation? { dms.conversation(dmChannelId) }
    private var notes: Bool { dm.map(dms.isNotes) ?? false }
    private var otherName: String { dm.map { chat.members[$0.otherUser.id]?.username ?? $0.otherUser.username } ?? "" }

    var body: some View {
        VStack(spacing: 0) {
            VStack(spacing: 0) {
                DMHeader(dm: dm, name: otherName, notes: notes, searching: $searching, verify: { comparing = true })
                // Down from the header's search button, and back up into it.
                if searching { searchBar.transition(.menu(.top)) }
            }
            // Over the call bar, which slides in from under its edge and back under it.
            .background(Theme.bgPrimary.ignoresSafeArea(edges: .top))
            .zIndex(2)
            CallBar(call: session.call, edge: .top).zIndex(1)
            ZStack {
                MessageList(rows: rows, actions: actions)
                    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { listWidth = $0 }
                if case .failed(let message)? = dms.histories[dmChannelId]?.firstPage, dms.histories[dmChannelId]?.messages.isEmpty ?? true {
                    VStack(spacing: 12) {
                        Text(message).type(.md).foregroundStyle(Theme.textSecondary)
                        Button("Retry") { Task { await dms.open(dmChannelId) } }
                            .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
                    }
                } else if dms.histories[dmChannelId]?.firstPage == .loading || dms.histories[dmChannelId] == nil {
                    DelayedSpinner()
                }
            }
            if let error = dms.errors[dmChannelId] {
                // Up out of the composer it sits on, and back down into it.
                DMErrorStrip(text: error, dismiss: { dms.clearError(dmChannelId) }, retry: { Task { await dms.retryEncryptionSetup(dmChannelId) } })
                    .transition(.slide(.bottom))
            }
            if let dm {
                DMKeysGate(dm: dm, name: otherName, notes: notes, comparing: $comparing) {
                    Composer(
                        placeholder: notes ? "Note to yourself" : "Message @\(otherName)",
                        text: $draft,
                        mode: $mode,
                        status: status,
                        author: { [chat] in chat.name(of: $0.senderId) },
                        uploads: session.uploads(for: "dm-\(dmChannelId)"),
                        source: SuggestionSource(members: members, presence: chat.presence, customEmoji: chat.customEmojis, emojiImages: emojiImages),
                        send: send,
                        allowsFiles: false,
                        filled: filled
                    )
                }
            }
        }
        .background(Theme.bgPrimary)
        .fullScreenCover(item: $viewing) { viewing in
            if case let .image(url, title) = viewing { ImageViewer(url: url, title: title) }
        }
        .sheet(item: $acting, onDismiss: {
            confirmingLink = linkAfterMenu
            linkAfterMenu = nil
        }) { message in
            DMMessageActions(message: message, canReply: !DMText.unreadable.contains(message.content), link: shownLink(message),
                             reply: { mode = .replying(message, ping: false) },
                             openLink: { url, masked in
                                 if masked { linkAfterMenu = url } else { UIApplication.shared.open(url) }
                             })
        }
        .confirmingLinks($confirmingLink)
        .task(id: dmChannelId) {
            draft = session.drafts["dm-\(dmChannelId)"] ?? ""
            filled += 1
            await dms.open(dmChannelId)
        }
        .task(id: chat.customEmojis.count) { await loadEmojiImages() }
        .task(id: chat.stickers.count) { await loadStickers() }
        .onChange(of: keys.keysVersion) { Task { await dms.decryptAgain() } }
        .onDisappear {
            session.drafts["dm-\(dmChannelId)"] = draft
            dms.close(dmChannelId)
        }
    }

    /// Who a DM's @ can name: the two of you.
    private var members: [Member] {
        guard let dm else { return [] }
        return chat.members.values.filter { $0.userId == dm.otherUser.id || $0.userId == session.me.id }
    }

    private var memberNames: Set<String> { Set(members.map(\.username)) }

    private var status: ComposerStatus {
        chat.isConnected ? .none : .reconnecting
    }

    private var searchBar: some View {
        HStack(spacing: 8) {
            TextField("", text: $query, prompt: Text("Search").foregroundStyle(Theme.textMuted))
                .type(.md)
                .foregroundStyle(Theme.textPrimary)
                .tint(Theme.accent)
                .submitLabel(.search)
                .onSubmit { Task { await dms.search(query, in: dmChannelId) } }
                .padding(.horizontal, 12)
                .frame(height: 36)
                .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgInput))
                .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.border))
                .accessibilityLabel("Search this conversation")
                .accessibilityIdentifier("dm-search")
            Button {
                query = ""
                dms.clearSearch()
                searching = false
            } label: {
                IconView(icon: .close, size: 18)
                    .foregroundStyle(Theme.textSecondary)
                    .frame(width: 36, height: 36)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Clear search")
        }
        .padding(.horizontal, Metrics.edge)
        .padding(.vertical, 8)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }

    /// Seals and sends: the field clears at once, and takes the text back if it couldn't go.
    private func send() -> Bool {
        let text = draft
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, chat.isConnected else { return false }
        let replying = mode
        mode = .writing
        Task {
            let sent: Bool
            if case let .replying(original, _) = replying, let message = dms.histories[dmChannelId]?.messages.first(where: { $0.id == original.id }) {
                sent = await dms.reply(text, to: message, author: chat.name(of: message.senderId), memberNames: memberNames)
            } else {
                sent = await dms.send(text, to: dmChannelId)
            }
            if !sent, draft.isEmpty {
                draft = text
                filled += 1
                mode = replying
            }
            if sent { session.drafts["dm-\(dmChannelId)"] = nil }
        }
        return true
    }

    /// The link the menu's Copy link and Open link are for: the first the message shows, and
    /// whether its text hides the address (messageActions.tsx `linkMasked`).
    private func shownLink(_ message: Message) -> (url: String, masked: Bool)? {
        let parsed = cache.parsed(message, chat.markupContext, me: chat.name(of: chat.me.id))
        let shown = MessageCapabilities.shownLinks(parsed.blocks)
        guard let first = shown.links.first else { return nil }
        return (first, shown.masked.contains(first))
    }

    private var actions: MessageListActions {
        MessageListActions(
            reachedOldest: { [dms, dmChannelId] in Task { await dms.loadOlder(dmChannelId) } },
            openActions: { acting = $0 },
            view: { viewing in
                switch viewing {
                case .image: self.viewing = viewing
                case .video(let url): Presenter.play(url)
                }
            },
            confirmLink: { confirmingLink = $0 }
        )
    }

    private func loadEmojiImages() async {
        for emoji in chat.customEmojis where emojiImages[emoji.name] == nil {
            let url = session.api.baseURL.appending(path: "api/files/\(emoji.attachmentId)/\(emoji.filename)")
            if let image = await ImageStore.shared.load(url) { emojiImages[emoji.name] = image }
        }
    }

    /// Every sticker of the set, at once, before any shows here.
    private func loadStickers() async {
        guard !chat.stickers.isEmpty else { return }
        let urls = chat.stickers.values.map { session.api.baseURL.appending(path: "api/files/\($0.attachmentId)/\($0.filename)") }
        await withTaskGroup(of: Void.self) { group in
            for url in urls { group.addTask { _ = await ImageStore.shared.load(url) } }
        }
        stickersReady = true
    }

    /// A DM as the rows read it: its text as decrypted here, and nothing the server would have
    /// added (no embeds, no files, no edit time).
    private func message(_ dm: DirectMessage) -> Message? {
        guard let text = dms.decrypted[dm.id] else { return nil }
        return Message(id: dm.id, channelId: dm.dmChannelId, senderId: dm.senderId, content: text, createdAt: dm.createdAt,
                       embeds: [], suppressEmbeds: true)
    }

    /// The list's rows, newest first (the list is drawn upside down).
    private var rows: [ChatRow] {
        guard let history = dms.histories[dmChannelId] else { return [] }
        let source = dms.searchResults ?? history.messages
        let messages = source.compactMap(message)
        let builder = RowBuilder(chat: chat, session: session, cache: cache, emoji: emojiImages, width: listWidth)
        let me = chat.name(of: chat.me.id)
        var rows: [ChatRow] = []
        var afterDivider = false
        let items = Timeline.items(messages, forceHead: { cache.parsed($0, chat.markupContext, me: me).reply != nil })
        for item in items {
            switch item.kind {
            case .day(let label):
                rows.append(ChatRow(id: item.id, kind: .day(label)))
                afterDivider = true
            case let .message(message, head):
                // A sticker waits for the whole set.
                if !stickersReady, cache.parsed(message, chat.markupContext, me: me).sticker != nil { continue }
                var model = builder.model(message, head: head, afterDivider: afterDivider, reactions: [])
                model.highlighted = acting?.id == message.id
                rows.append(ChatRow(id: message.id, kind: .message(model)))
                afterDivider = false
            }
        }
        rows.reverse()
        if dms.searchResults == nil {
            if history.loadingOlder {
                rows.append(ChatRow(id: "older", kind: .loadingOlder))
            } else if !history.hasMore, history.firstPage == .loaded, let dm {
                rows.append(ChatRow(id: "start", kind: .conversationStart(ConversationStartModel(
                    name: otherName, image: chat.image(of: dm.otherUser.id) ?? dm.otherUser.image, notes: notes))))
            }
        } else if messages.isEmpty {
            rows.append(ChatRow(id: "none", kind: .day("No messages match.")))
        }
        return rows
    }
}

/// The conversation's header: back, who it is with (and whether they're on), Verify, Search.
private struct DMHeader: View {
    let dm: DirectConversation?
    let name: String
    let notes: Bool
    @Binding var searching: Bool
    let verify: () -> Void
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(Navigator.self) private var nav

    private static let statusLabels = ["online": "Online", "idle": "Idle", "dnd": "Do not disturb", "offline": "Offline", "invisible": "Offline"]

    var body: some View {
        let status = dm.map { chat.presence[$0.otherUser.id] ?? "offline" } ?? "offline"
        HStack(spacing: 8) {
            BackButton { nav.back() }
            if let dm {
                Avatar(name: name, url: chat.image(of: dm.otherUser.id) ?? dm.otherUser.image, size: 28, status: notes ? nil : status)
                VStack(alignment: .leading, spacing: 0) {
                    Text(name)
                        .type(size: 17, leading: 21, .bold)
                        .foregroundStyle(Theme.textPrimary)
                        .lineLimit(1)
                    Text(notes ? "Notes to yourself" : Self.statusLabels[status] ?? "Offline")
                        .type(.xs)
                        .foregroundStyle(Theme.textMuted)
                        .lineLimit(1)
                }
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
            }
            Spacer(minLength: 8)
            // Verify while this phone has the account's key to work a code out from; never in notes.
            if !notes, session.keys.mode == .ready || session.keys.mode == .unset {
                Button(action: verify) {
                    HStack(spacing: 5) {
                        IconView(icon: .shieldCheck, size: 16)
                        Text("Verify").type(.sm, .medium)
                    }
                    .foregroundStyle(Theme.textSecondary)
                    .padding(.horizontal, 10)
                    .frame(height: 32)
                    .background(Capsule().fill(Theme.textPrimary.opacity(0.05)))
                    .overlay(Capsule().strokeBorder(Theme.border))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Verify encryption with \(name)")
                .accessibilityIdentifier("dm-verify")
            }
            Button { searching.toggle() } label: {
                IconView(icon: .search, size: 19)
                    .foregroundStyle(Theme.textSecondary)
                    .frame(width: 40, height: 40)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Search this conversation")
        }
        .padding(.leading, 4)
        .padding(.trailing, 8)
        .frame(height: Theme.headerHeight)
        .background(Theme.bgPrimary)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }
}

/// The desktop's `.dm-error`: what went wrong sending, its triangle, Dismiss and Retry.
private struct DMErrorStrip: View {
    let text: String
    let dismiss: () -> Void
    let retry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                IconView(icon: .triangleAlert, size: 16).foregroundStyle(Theme.danger).padding(.top, 1)
                Text(text).type(.sm).foregroundStyle(Theme.textPrimary).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            HStack(spacing: 8) {
                Spacer(minLength: 0)
                Button("Dismiss", action: dismiss).buttonStyle(FluxButtonStyle(variant: .ghost, height: 32, fullWidth: false))
                Button("Retry", action: retry).buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
            }
        }
        .padding(.leading, 12)
        .padding([.top, .bottom, .trailing], 8)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.dangerSoft))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.border))
        .padding(.horizontal, Metrics.edge)
        .padding(.bottom, 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("dm-error")
    }
}

/// What a DM's message offers: Reply and Copy text, as the desktop's DM menu does.
private struct DMMessageActions: View {
    let message: Message
    let canReply: Bool
    /// The first link the message shows, and whether its text hides the address.
    let link: (url: String, masked: Bool)?
    let reply: () -> Void
    let openLink: (URL, Bool) -> Void
    @Environment(\.dismiss) private var dismiss

    private var hasText: Bool { !message.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    /// A DM's menu is the desktop's with only what a DM has (messageActions.tsx): Reply, then
    /// Copy text, Copy link and Open link.
    var body: some View {
        let rows = (canReply ? 1 : 0) + (hasText ? 1 : 0) + (link == nil ? 0 : 2)
        VStack(alignment: .leading, spacing: 0) {
            if canReply {
                action("Reply", .reply) { reply() }
            }
            if hasText {
                action("Copy text", .copy) { UIPasteboard.general.string = message.content }
            }
            if let link, let url = URL(string: link.url) {
                action("Copy link", .link) { UIPasteboard.general.string = link.url }
                action("Open link", .externalLink) { openLink(url, link.masked) }
            }
        }
        .padding(.top, 16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(Theme.bgTertiary)
        .presentationDetents([.height(CGFloat(rows) * 50 + 50)])
        .presentationDragIndicator(.visible)
    }

    private func action(_ title: String, _ icon: Icon, _ run: @escaping () -> Void) -> some View {
        Button {
            run()
            dismiss()
        } label: {
            HStack(spacing: 14) {
                IconView(icon: icon, size: 20).foregroundStyle(Theme.textSecondary)
                Text(title).type(.md, .medium).foregroundStyle(Theme.textPrimary)
                Spacer()
            }
            .padding(.horizontal, 20)
            .frame(height: 50)
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityIdentifier("dm-action-\(title.lowercased().replacingOccurrences(of: " ", with: "-"))")
    }
}

/// The beginning of a conversation: who it is with, and that it is end-to-end encrypted.
struct ConversationStartModel: Equatable {
    let name: String
    let image: String?
    let notes: Bool
}

struct ConversationStart: View {
    let model: ConversationStartModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Avatar(name: model.name, url: model.image, size: 64)
                .padding(.bottom, 8)
            Text(verbatim: model.name)
                .type(.xl3, .semibold)
                .foregroundStyle(Theme.textPrimary)
            Text(model.notes
                 ? "Your notes to yourself. Only your computers can read them, on every computer you sign in on."
                 : "This is the beginning of your direct messages with \(model.name).")
                .type(.md)
                .foregroundStyle(Theme.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 6) {
                IconView(icon: .lock, size: 14)
                Text("End-to-end encrypted").type(.sm, .medium)
            }
            .foregroundStyle(Theme.textMuted)
            .padding(.top, 2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 40)
        .padding(.horizontal, Metrics.edge)
        .padding(.bottom, 16)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("dm-start")
    }
}
