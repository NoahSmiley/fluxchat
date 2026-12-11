import FluxChat
import FluxProtocol
import SwiftUI
import UIKit

/// A channel or a thread: the header, its history above the composer, newest at the bottom. A
/// thread opens with the message it started from at its top, as the desktop's panel does. The
/// header's name drops the channel menu over the chat; its faces open the people sheet, and
/// beside them a channel's threads and pins (a thread's Follow and its menu).
///
/// It opens on what this phone holds of the history at once and refreshes it under you; where the
/// list was left, or the "New" divider when there is something unread above the fold.
struct ChatScreen: View, Equatable {
    let channelId: String
    /// In Home, under its channel bar and call bar: no header or call bar of its own. The channel
    /// bar's threads and pins open this chat's sheets (`Navigator.chatPanel`).
    var embedded = false

    /// The same chat as before, whatever its parent redrew: Home's body runs again as its channel
    /// menu opens and closes, and each time it ran this one's too, building every row of the
    /// channel again. What it reads of the store and the navigator still redraws it.
    nonisolated static func == (lhs: ChatScreen, rhs: ChatScreen) -> Bool {
        lhs.channelId == rhs.channelId && lhs.embedded == rhs.embedded
    }
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(Navigator.self) private var nav
    @State private var draft = ""
    @State private var mode = ComposerMode.writing
    /// What was being written before an edit took the field.
    @State private var savedDraft = ""
    /// Bumped whenever the draft is put in from here, so the composer's caret goes to its end.
    @State private var filled = 0
    @State private var acting: Message?
    /// What the actions sheet asked for that needs it gone first (an alert or another sheet has
    /// nothing to present from while it leaves).
    @State private var afterSheet: AfterSheet?
    @State private var deleting: Message?
    @State private var removingEmbeds: Message?
    @State private var reacting: Message?
    @State private var forwarding: Message?
    @State private var reactors: Reactors?
    // The app's one: swapping back to a channel finds its messages worked out.
    private let cache = ParseCache.shared
    @State private var emojiImages: [String: UIImage] = [:]
    /// The list's width: pictures and cards fit the text column inside it.
    @State private var listWidth: CGFloat = 0
    @State private var viewing: Gallery?
    /// A file being fetched to open, by name.
    @State private var opening: String?
    /// A thread's own description and the message it started from, from the server (a thread
    /// opened from a notification may be one this phone hasn't listed).
    @State private var fetchedThread: ChatThread?
    @State private var starter: Message??
    /// The channel menu, dropped from the header's name.
    @State private var switching = false
    @State private var showingPeople = false
    @State private var showingPins = false
    @State private var showingThreads = false
    @State private var creatingPoll = false
    @State private var renaming: String?
    @State private var deletingThread = false
    @State private var confirmingLink: URL?
    /// A message jumped to, marked for a moment.
    @State private var flashId: String?
    @State private var position = ListPosition()
    /// When this look at the channel began: what arrives after it isn't unread.
    @State private var openedAt = Date()
    /// A message from someone else that arrived while you read further up: the divider and the
    /// count of what came since.
    @State private var liveUnreadId: String?
    /// You wrote since opening: the divider goes, as the desktop's does.
    @State private var cleared = false
    @State private var proxy = MessageListProxy()
    /// A word over the list for a moment ("Copied", "Saved to Photos").
    @State private var toast: String?
    /// What the pill over the list says (the toast, or a file opening), kept while it leaves.
    @State private var pillText: String?
    @State private var pillLeaving = false

    private enum AfterSheet: Equatable {
        case delete(Message)
        case react(Message)
        case forward(Message)
        case removeEmbeds(Message)
        /// A masked link's Open link: where it goes, asked about as a tap on it asks.
        case confirmLink(URL)
        /// Open image: the message's first photo, full screen.
        case viewImage(Message)
    }

    struct Reactors: Identifiable {
        let message: Message
        let emoji: String
        var id: String { message.id + emoji }
    }

    struct Gallery: Identifiable {
        let items: [GalleryItem]
        let index: Int
        var id: String { items.indices.contains(index) ? items[index].url.absoluteString : "none" }
    }

    private var thread: ChatThread? { chat.thread(channelId) ?? fetchedThread }
    private var isThread: Bool { chat.channel(channelId) == nil && (thread != nil || PushCenter.shared.placeNames[channelId] != nil) }

    var body: some View {
        // A thread opened from a notification may not be listed yet: the notification named it.
        let name = chat.placeName(channelId) ?? fetchedThread?.name ?? PushCenter.shared.placeNames[channelId] ?? ""
        alerts(sheets(lifecycle(pill(screen(name: name)))))
    }

    /// The header, the list over the composer, and the channel menu when it is down.
    private func screen(name: String) -> some View {
        let history = chat.histories[channelId]
        let unreadId = unreadFrom(history)
        let rows = rows(history, channelName: name, unreadId: unreadId)
        return VStack(spacing: 0) {
            if !embedded {
                ChatHeader(title: name, thread: thread.map { thread in
                    (channel: chat.channel(thread.parentChannelId)?.name ?? "", channelId: thread.parentChannelId, archived: thread.archived)
                }, menuOpen: switching, openMenu: { setSwitching(!switching) }, openPeople: {
                    setSwitching(false)
                    showingPeople = true
                }, extras: AnyView(ChatHeaderExtras(
                    channelId: channelId, isThread: isThread,
                    showThreads: { showingThreads = true },
                    showPins: { showingPins = true },
                    rename: { renaming = thread?.name ?? "" },
                    delete: { deletingThread = true }
                )))
                // Over the call bar, which slides in from under its edge and back under it.
                .background(Theme.bgPrimary.ignoresSafeArea(edges: .top))
                .zIndex(2)
                // The call you're in, under the header.
                CallBar(call: session.call, edge: .top).zIndex(1)
            }
            ZStack(alignment: .top) {
            VStack(spacing: 0) {
            ZStack(alignment: .bottom) {
                MessageList(rows: rows, actions: actions, proxy: proxy, opening: opening(unreadId: unreadId),
                            onPosition: { position = $0 })
                    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { listWidth = $0 }
                if history?.messages.isEmpty ?? true, !isThread {
                    Group {
                        switch history?.firstPage {
                        case .failed(let message)?:
                            VStack(spacing: 12) {
                                Text(message)
                                    .type(.md)
                                    .foregroundStyle(Theme.textSecondary)
                                Button("Retry") { Task { await chat.loadNewest(channelId) } }
                                    .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
                            }
                        case .loading?, nil:
                            DelayedSpinner()
                        case .loaded?:
                            EmptyView()
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                if !position.atBottom, position.far || newCount(history) > 0 {
                    // Up from the composer's edge as you read away from the newest, back down
                    // into it as you return.
                    JumpToPresent(newCount: newCount(history), since: liveSince(history)) {
                        proxy.scrollToBottom(animated: !position.far)
                    }
                    .padding(.bottom, 8)
                    .transition(.slide(.bottom, by: Motion.Travel.message))
                }
            }
            Composer(
                placeholder: "Message \(name)",
                text: $draft,
                mode: $mode,
                status: status,
                author: { [chat] in chat.displayName(of: $0.senderId) },
                uploads: session.uploads(for: channelId),
                source: SuggestionSource(members: Array(chat.members.values), presence: chat.presence,
                                         customEmoji: chat.customEmojis, emojiImages: emojiImages),
                send: send,
                focusOnAppear: nav.focusComposer,
                // Polls are for the channel itself: a thread's composer offers none.
                createPoll: isThread ? nil : { creatingPoll = true },
                expressions: ComposerExpressions(
                    sendSticker: { sendExpression("<sticker:\($0.id)>") },
                    sendGif: { gif, query in sendGif(gif, query: query) }
                ),
                filled: filled
            )
            }
            if switching {
                // The scrim fades (it isn't content); the menu drops from the header's name.
                Theme.scrim
                    .ignoresSafeArea(edges: .bottom)
                    .onTapGesture { setSwitching(false) }
                    .transition(.opacity)
                    .accessibilityHidden(true)
                ChannelSwitcher(current: channelId) { setSwitching(false) }
                    .padding(.top, 6)
                    .padding(.bottom, 24)
                    .transition(.menu(.top))
            }
            }
        }
        .background(Theme.bgPrimary)
    }

    /// The pill over the list ("Copied", "Opening plan.pdf"): down from the top edge it lives on,
    /// and back up into it. Its own state moves it, not a transition: what puts it up is often the
    /// message's sheet closing, whose change comes with SwiftUI's animations off.
    private func pill(_ view: some View) -> some View {
        let label = opening.map { "Opening \($0)" } ?? toast
        return view
        .overlay(alignment: .top) {
            if let pillText {
                Pill(text: pillText, spinning: opening != nil, leaving: pillLeaving)
                    .padding(.top, embedded ? 8 : Theme.headerHeight + 8)
            }
        }
        .onChange(of: label) { _, label in
            if let label {
                pillLeaving = false
                pillText = label
            } else if pillText != nil {
                withAnimation(Motion.exit) { pillLeaving = true }
                Task {
                    try? await Task.sleep(for: .milliseconds(300))
                    if pillLeaving { pillText = nil }
                }
            }
        }
    }

    /// Opening and leaving: the draft, the read point, the thread's details, a jump on its way.
    private func lifecycle(_ view: some View) -> some View {
        let history = chat.histories[channelId]
        return view
        .sheet(isPresented: $showingPeople) { PeopleSheet() }
        .fullScreenCover(item: $viewing) { gallery in
            ImageViewer(items: gallery.items, index: gallery.index)
        }
        .task(id: channelId) {
            fill(session.drafts[channelId] ?? "")
            nav.focusComposer = false
            openedAt = Date()
            liveUnreadId = nil
            cleared = false
            await chat.open(channelId)
        }
        .task(id: channelId) { await loadThread() }
        .task(id: chat.customEmojis.count) { await loadEmojiImages() }
        // A jump (a search result, a pin, a reply's quote) once its history reaches the message.
        .task(id: chat.jumpTarget) { await showJump() }
        .onDisappear {
            session.drafts[channelId] = mode.isEditing ? savedDraft : draft
            chat.scrollSpots[channelId] = proxy.spot()
            chat.stopTyping(in: channelId)
            chat.close(channelId)
            session.saveSnapshotSoon()
        }
        .onChange(of: draft) { _, text in
            guard !mode.isEditing else { return }
            session.drafts[channelId] = text
            if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                chat.stopTyping(in: channelId)
            } else {
                chat.noteTyping(in: channelId)
            }
        }
        .onChange(of: history?.messages.last?.id) { _, _ in arrived(history) }
        // Out of editing, saved or closed with its x: what was being written before comes back.
        .onChange(of: mode) { old, new in
            guard case .editing = old, !new.isEditing else { return }
            fill(savedDraft)
            savedDraft = ""
        }
        // In Home: the channel bar's threads or pins.
        .onChange(of: embedded ? nav.chatPanel : nil) { _, panel in
            guard let panel else { return }
            nav.chatPanel = nil
            switch panel {
            case .threads: showingThreads = true
            case .pins: showingPins = true
            }
        }
        #if DEBUG
        // For looking at screens: the channel menu (`-FluxMenu YES`), the people sheet
        // (`-FluxPeople YES`), pins (`-FluxPins YES`), threads (`-FluxThreads YES`) or Create
        // poll (`-FluxCreatePoll YES`), once. In Home, Home drops its own menu and people sheet.
        .task {
            guard !Self.openedDebugPanel else { return }
            Self.openedDebugPanel = true
            try? await Task.sleep(for: .milliseconds(600))
            let defaults = UserDefaults.standard
            if !embedded, defaults.bool(forKey: "FluxMenu") { setSwitching(true) }
            if !embedded, defaults.bool(forKey: "FluxPeople") { showingPeople = true }
            if defaults.bool(forKey: "FluxPins") { showingPins = true }
            if defaults.bool(forKey: "FluxThreads") { showingThreads = true }
            if defaults.bool(forKey: "FluxCreatePoll") { creatingPoll = true }
        }
        // For looking at screens: `-FluxActionsFor <words>` opens a message's actions once it's in.
        .onChange(of: history?.messages.count ?? 0) {
            guard acting == nil, !Self.openedActions, let words = UserDefaults.standard.string(forKey: "FluxActionsFor"),
                  let message = history?.messages.last(where: { $0.content.contains(words) }) else { return }
            Self.openedActions = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { acting = message }
        }
        #endif
    }

    /// The message's sheet and what it opens; the header's pins, threads and Create poll.
    private func sheets(_ view: some View) -> some View {
        view
        .sheet(item: $acting, onDismiss: afterActions) { message in
            MessageActionsSheet(
                message: message,
                caps: capabilities(message),
                quick: quickReactions,
                chosen: Set(chat.reactions(of: message).filter { $0.userIds.contains(chat.me.id) }.map(\.emoji)),
                photos: photos(of: message).count,
                perform: { perform($0, on: message) }
            )
        }
        .sheet(item: $reacting) { message in
            EmojiPicker(custom: chat.customEmojis, images: emojiImages) { emoji in
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                // From the whole picker, a reaction is only ever added, as the desktop's.
                if !chat.reactions(of: message).contains(where: { $0.emoji == emoji && $0.userIds.contains(chat.me.id) }) {
                    chat.toggleReaction(emoji, on: message)
                }
            }
        }
        .sheet(item: $forwarding) { ForwardSheet(message: $0) }
        .sheet(item: $reactors) { shown in
            ReactorsSheet(groups: chat.reactions(of: shown.message), initial: shown.emoji,
                          nameOf: { chat.displayName(of: $0) }, imageOf: { chat.image(of: $0) }, me: chat.me.id)
        }
        .sheet(isPresented: $showingPins) {
            PinsSheet(channelId: channelId) { message in jump(to: message) }
        }
        .sheet(isPresented: $showingThreads) {
            ThreadsSheet(channelId: channelId) { thread in nav.push(thread.id) }
        }
        .sheet(isPresented: $creatingPoll) { CreatePollSheet(channelId: channelId) }
    }

    /// What asks first: deleting, removing embeds, renaming or deleting the thread, a masked link.
    private func alerts(_ view: some View) -> some View {
        view
        .confirmingLinks($confirmingLink)
        // The message travels with the alert: closing it clears `deleting` before a button's action
        // could read it.
        .alert(deleteTitle, isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
               presenting: deleting) { message in
            Button("Cancel", role: .cancel) {}
            Button("Delete", role: .destructive) { chat.delete(message) }
        } message: { message in
            Text(deletePreview(message))
        }
        .alert("Remove embeds", isPresented: Binding(get: { removingEmbeds != nil }, set: { if !$0 { removingEmbeds = nil } }),
               presenting: removingEmbeds) { message in
            Button("Cancel", role: .cancel) {}
            Button("Remove embeds", role: .destructive) { chat.removeEmbeds(message) }
        } message: { _ in
            Text("The previews of this message's links will be removed for everyone.")
        }
        .alert("Rename thread", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Thread name", text: Binding(get: { renaming ?? "" }, set: { renaming = String($0.prefix(100)) }))
            Button("Cancel", role: .cancel) {}
            Button("Save") { rename(to: renaming ?? "") }
        }
        .alert("Delete thread", isPresented: $deletingThread) {
            Button("Cancel", role: .cancel) {}
            Button("Delete", role: .destructive) { deleteThread() }
        } message: {
            Text("\(thread?.name ?? "This thread") will be removed for everyone, with its messages. This can't be undone.")
        }
    }

    #if DEBUG
    @MainActor private static var openedActions = false
    @MainActor private static var openedDebugPanel = false
    #endif

    /// Drops the channel menu or takes it back up; the keyboard goes while it is down.
    private func setSwitching(_ open: Bool) {
        if open {
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        }
        withAnimation(open ? Motion.enterSmall : Motion.exitSmall) { switching = open }
    }

    /// The line above the field: "Reconnecting…" while the socket is down, the server's last
    /// refusal, or who is typing, by the names the community shows.
    private var status: ComposerStatus {
        if !chat.isConnected { return .reconnecting }
        if let notice = chat.notice { return .notice(notice) }
        let names = (chat.typing[channelId] ?? []).map { chat.displayName(of: $0) }
        return names.isEmpty ? .none : .typing(names)
    }

    /// The draft, put in from here: the composer's caret goes to its end.
    private func fill(_ text: String) {
        draft = text
        filled += 1
    }

    private func send() -> Bool {
        let uploads = session.uploads(for: channelId)
        switch mode {
        case .writing:
            guard uploads.isReady, chat.send(draft, to: channelId, attachmentIds: uploads.uploadedIds) else { return false }
            uploads.clear()
        case let .replying(original, ping):
            guard uploads.isReady, chat.reply(draft, to: original, ping: ping, attachmentIds: uploads.uploadedIds) else { return false }
            uploads.clear()
            mode = .writing
        case .editing(let message):
            // Emptied, it changes nothing, as on the desktop.
            let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty {
                guard chat.edit(message, to: text) else { return false }
            }
            // The draft from before the edit comes back (onChange of the mode).
            mode = .writing
            return false
        }
        session.drafts[channelId] = nil
        chat.stopTyping(in: channelId)
        sent()
        return true
    }

    /// Something of yours went: the divider goes, and the list shows the newest.
    private func sent() {
        cleared = true
        liveUnreadId = nil
        proxy.scrollToBottom(animated: true)
    }

    /// A sticker or a GIF, at once on its own (with the reply's quote when replying); the draft
    /// and its files stay.
    private func sendExpression(_ content: String) {
        if case let .replying(original, ping) = mode {
            if chat.reply(content, to: original, ping: ping) { mode = .writing }
        } else {
            chat.send(content, to: channelId)
        }
        sent()
    }

    /// The server is told first (it has the GIF's embed ready as the message lands), for at most
    /// a moment and a half.
    private func sendGif(_ gif: Gif, query: String) {
        let api = session.api
        Task {
            await withTaskGroup(of: Void.self) { group in
                group.addTask { _ = try? await api.shareGif(gif.id, query: query) }
                group.addTask { try? await Task.sleep(for: .milliseconds(1500)) }
                await group.next()
                group.cancelAll()
            }
            sendExpression(gif.url)
        }
    }

    // MARK: The message's actions

    private func capabilities(_ message: Message) -> MessageCapabilities {
        let parsed = cache.parsed(message, chat.markupContext, me: chat.name(of: chat.me.id))
        // The links as the row draws them: a forward shows its original's text in place of its own.
        let shown = MessageCapabilities.shownLinks(message.forward == nil ? parsed.blocks : parsed.forwardBlocks)
        return MessageCapabilities.of(
            message, me: chat.me.id, isAdmin: chat.isAdmin, inThread: isThread, sticker: parsed.sticker != nil,
            links: shown.links, maskedLinks: shown.masked, hasEmbeds: !(message.embeds ?? []).isEmpty,
            following: message.thread.map { chat.isFollowing($0.id) } ?? false
        )
    }

    private func perform(_ action: MessageAction, on message: Message) {
        switch action {
        case .react(let emoji):
            chat.toggleReaction(emoji, on: message)
        case .moreReactions:
            afterSheet = .react(message)
        case .reply:
            reply(to: message)
        case .toggleFollow:
            guard let thread = chat.thread(startedBy: message) else { return }
            Task { await chat.setFollowing(thread.id, !chat.isFollowing(thread.id)) }
        case .edit:
            savedDraft = draft
            fill(Replies.parse(message.content, memberNames: chat.memberNames).body)
            mode = .editing(message)
        case .forward:
            afterSheet = .forward(message)
        case .togglePin:
            chat.setPinned(message, message.pinnedAt == nil)
        case .copyText:
            UIPasteboard.general.string = MessageCapabilities.copyText(message)
            say("Copied")
        case .copyLink(let link):
            UIPasteboard.general.string = link
            say("Link copied")
        case let .openLink(link, masked):
            guard let url = URL(string: link) else { return }
            // A masked link asks once the sheet has gone; one the text spells out opens, as a tap on it does.
            if masked { afterSheet = .confirmLink(url) } else { UIApplication.shared.open(url) }
        case .openImage:
            afterSheet = .viewImage(message)
        case .saveImages:
            let urls = photos(of: message).map(\.url)
            Task {
                let done = await PhotoSaver.save(urls)
                UINotificationFeedbackGenerator().notificationOccurred(done ? .success : .error)
                say(done ? "Saved to Photos" : "Couldn't save to Photos")
            }
        case .removeEmbeds:
            afterSheet = .removeEmbeds(message)
        case .delete:
            afterSheet = .delete(message)
        }
    }

    /// Asked only once the sheet has gone.
    private func afterActions() {
        guard let next = afterSheet else { return }
        afterSheet = nil
        switch next {
        case .delete(let message): deleting = message
        case .react(let message): reacting = message
        case .forward(let message): forwarding = message
        case .removeEmbeds(let message): removingEmbeds = message
        case .confirmLink(let url): confirmingLink = url
        case .viewImage(let message):
            // The viewer a tap on the photo opens: from there a swipe goes through the channel's pictures.
            if let first = photos(of: message).first { viewing = gallery(opening: first.url, title: first.attachment.filename) }
        }
    }

    /// In a channel a reply goes in the message's thread, started from it if it has none, with the
    /// composer ready; in a thread, where threads don't nest, a reply quotes inline.
    private func reply(to message: Message) {
        if isThread {
            mode = .replying(message, ping: true)
        } else {
            session.drafts[channelId] = draft
            nav.replyInThread(to: message, thread: chat.thread(startedBy: message))
        }
    }

    private var deleteTitle: String {
        guard let deleting, deleting.senderId != chat.me.id else { return "Delete message" }
        return "Delete \(chat.displayName(of: deleting.senderId))'s message"
    }

    /// The message itself, so you can see it's the right one, then what deleting does.
    private func deletePreview(_ message: Message) -> String {
        let snippet = Replies.snippet(of: message.content, max: 240).trimmingCharacters(in: .whitespaces)
        let files = message.attachments.count
        var lines: [String] = []
        if !snippet.isEmpty { lines.append("\(chat.displayName(of: message.senderId)): \(snippet)") }
        if files > 0 { lines.append("\(files) \(files == 1 ? "attachment" : "attachments")") }
        lines.append("It will be removed for everyone. This can't be undone.")
        return lines.joined(separator: "\n\n")
    }

    private func rename(to name: String) {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != thread?.name else { return }
        Task {
            do {
                try await chat.renameThread(channelId, to: trimmed)
            } catch {
                chat.report((error as? APIError)?.message ?? "Couldn't rename the thread.")
            }
        }
    }

    private func deleteThread() {
        Task {
            do {
                try await chat.deleteThread(channelId)
                nav.back()
            } catch {
                chat.report("Couldn't delete the thread.")
            }
        }
    }

    private func say(_ text: String) {
        // The pill moves itself in and out (the overlay in `lifecycle`).
        toast = text
        Task {
            try? await Task.sleep(for: .seconds(2))
            if toast == text { toast = nil }
        }
    }

    // MARK: Reading

    /// Where the "New" divider goes: the first unread when the channel was opened, or the first
    /// message from someone else that came while you read further up; none once you wrote.
    private func unreadFrom(_ history: ChannelHistory?) -> String? {
        guard !cleared, history?.firstPage == .loaded else { return nil }
        return chat.unreadMarker(in: channelId, openedAt: openedAt) ?? liveUnreadId
    }

    private func opening(unreadId: String?) -> MessageList.Opening {
        if let spot = chat.scrollSpots[channelId] { return .spot(spot) }
        if unreadId != nil { return .row(ChatRow.unreadId) }
        return .bottom
    }

    /// A message arrived: from someone else while you read further up, it starts the live count.
    private func arrived(_ history: ChannelHistory?) {
        guard let last = history?.messages.last, (Timestamp.parse(last.createdAt) ?? .distantPast) > openedAt else { return }
        if last.senderId == chat.me.id {
            // Yours (a poll, a forward here, one from another device): the list shows it. At the
            // bottom it already does, and a scroll there would only move what is under a finger.
            cleared = true
            liveUnreadId = nil
            if !position.atBottom { proxy.scrollToBottom(animated: true) }
        } else if liveUnreadId == nil, !position.atBottom {
            liveUnreadId = last.id
            cleared = false
        }
    }

    private func newCount(_ history: ChannelHistory?) -> Int {
        guard let liveUnreadId, let messages = history?.messages else { return 0 }
        return Unread.count(from: liveUnreadId, in: messages, me: chat.me.id)
    }

    private func liveSince(_ history: ChannelHistory?) -> String? {
        guard let liveUnreadId, let message = history?.messages.first(where: { $0.id == liveUnreadId }),
              let time = Timestamp.parse(message.createdAt) else { return nil }
        return Timeline.clock(time)
    }

    /// Jumps to a message in this channel (or its thread): its history loads back to it, and the
    /// list brings it into view and marks it.
    private func jump(to message: Message) {
        if message.channelId == channelId {
            Task { await chat.jump(to: JumpTarget(message)) }
        } else {
            nav.push(message.channelId)
            Task { await chat.jump(to: JumpTarget(message)) }
        }
    }

    private func showJump() async {
        guard let target = chat.jumpTarget, target.channelId == channelId else { return }
        // The rows reach the list first.
        try? await Task.sleep(for: .milliseconds(150))
        chat.jumped()
        if proxy.reveal(target.messageId, at: .center, animated: true) { flash(target.messageId) }
    }

    private func flash(_ id: String) {
        flashId = id
        Task {
            try? await Task.sleep(for: .seconds(1.6))
            if flashId == id { flashId = nil }
        }
    }

    /// A tap on a reply's quote: the message it answers, the latest before it by the quote's
    /// author whose text holds the quote's start.
    private func openReply(_ message: Message) {
        guard let messages = chat.histories[channelId]?.messages,
              let index = messages.firstIndex(where: { $0.id == message.id }),
              let reply = cache.parsed(message, chat.markupContext, me: chat.name(of: chat.me.id)).reply else { return }
        let authorId = chat.members.values.first { $0.username == reply.author }?.userId
        guard let target = Nudges.replyTarget(in: messages, before: index, reply: reply, authorId: authorId) else { return }
        if proxy.reveal(target.id, at: .center, animated: true) { flash(target.id) }
    }

    // MARK: Pictures and files

    /// A message's photos, its own or a forward's.
    private func photos(of message: Message) -> [AttachmentFile] {
        let files = message.forward?.attachments.map(\.attachment) ?? message.attachments
        return files.filter(\.isImage).map { AttachmentFile(attachment: $0, url: session.api.fileURL($0)) }
    }

    /// Every photo in the history loaded, oldest first: the viewer goes through them.
    private func gallery(opening url: URL, title: String) -> Gallery {
        let items = (chat.histories[channelId]?.messages ?? []).flatMap { message in
            photos(of: message).map { GalleryItem(url: $0.url, title: $0.attachment.filename) }
        }
        if let index = items.firstIndex(where: { $0.url == url }) { return Gallery(items: items, index: index) }
        // An embed's picture: on its own.
        return Gallery(items: [GalleryItem(url: url, title: title)], index: 0)
    }

    private var actions: MessageListActions {
        MessageListActions(
            reachedOldest: { [chat, channelId] in Task { await chat.loadOlder(channelId) } },
            openActions: { acting = $0 },
            toggleReaction: { [chat] emoji, message in chat.toggleReaction(emoji, on: message) },
            view: { viewing in
                switch viewing {
                case let .image(url, title): self.viewing = gallery(opening: url, title: title)
                case .video(let url): Presenter.play(url)
                }
            },
            openFile: { file in open(file) },
            vote: { [chat] answers, message in chat.vote(answers, in: message) },
            openThread: { [nav] id in nav.push(id) },
            openReply: { openReply($0) },
            reply: { message in
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                reply(to: message)
            },
            continueInThread: { message in reply(to: message) },
            showReactors: { message, emoji in reactors = Reactors(message: message, emoji: emoji) },
            openPerson: { [nav] userId in nav.person = userId },
            endPoll: { [chat] message in chat.endPoll(message) },
            refreshPoll: { [chat] message in Task { await chat.refreshPoll(message) } },
            confirmLink: { confirmingLink = $0 }
        )
    }

    /// The person's favorites first, then a few everyone reaches for.
    private var quickReactions: [String] {
        var seen = Set<String>()
        return (chat.favoriteEmoji + ["👍", "❤️", "😂", "😮", "😢", "🔥"])
            .filter { seen.insert($0).inserted }
            // Five, then the whole picker: what fits across the sheet.
            .prefix(5)
            .map { $0 }
    }

    /// A file from a message, fetched once and shown in Quick Look.
    private func open(_ file: AttachmentFile) {
        guard opening == nil else { return }
        opening = file.attachment.filename
        Task {
            defer { opening = nil }
            guard let local = try? await FileDownloads.fetch(file) else {
                chat.report("Couldn't open \(file.attachment.filename).")
                return
            }
            Presenter.preview(local)
        }
    }

    /// The community's emoji pictures, set once when all are in: each one set alone rebuilt the
    /// whole list and redrew every row, as many times as there are emoji, on each channel swap.
    /// Those already in memory come first, at once.
    private func loadEmojiImages() async {
        var images = emojiImages
        var missing: [(name: String, url: URL)] = []
        for emoji in chat.customEmojis where images[emoji.name] == nil {
            let url = session.api.baseURL.appending(path: "api/files/\(emoji.attachmentId)/\(emoji.filename)")
            if let image = ImageStore.shared.cached(url) { images[emoji.name] = image } else { missing.append((emoji.name, url)) }
        }
        if images.count != emojiImages.count { emojiImages = images }
        guard !missing.isEmpty else { return }
        for (name, url) in missing {
            if let image = await ImageStore.shared.load(url) { images[name] = image }
        }
        if images.count != emojiImages.count { emojiImages = images }
    }

    /// A thread's description and starter: from its channel's history when it is loaded, else asked.
    private func loadThread() async {
        guard chat.channel(channelId) == nil else { return }
        if let known = chat.thread(channelId), let id = known.starterMessageId,
           let found = chat.histories[known.parentChannelId]?.messages.first(where: { $0.id == id }) {
            starter = .some(found)
            // Whether this person follows it comes only in an answer to them.
            if known.following == nil, let answer = try? await session.api.thread(id: channelId) { chat.remember(answer.thread) }
            return
        }
        guard let answer = try? await session.api.thread(id: channelId) else { return }
        fetchedThread = answer.thread
        chat.remember(answer.thread)
        starter = .some(answer.starter)
    }

    private var builder: RowBuilder {
        RowBuilder(chat: chat, session: session, cache: cache, emoji: emojiImages, width: listWidth)
    }

    /// The list's rows, newest first: it is drawn upside down, so it starts at the bottom and
    /// older pages land above without moving what is on screen.
    private func rows(_ history: ChannelHistory?, channelName: String, unreadId: String?) -> [ChatRow] {
        guard let history else { return [] }
        let builder = builder
        let pass = builder.pass
        var rows: [ChatRow] = []
        rows.reserveCapacity(history.messages.count + 8)
        var afterDivider = false
        // Messages collecting replies in the channel offer Continue in a thread.
        let nudged = isThread ? [] : Nudges.nudged(
            history.messages,
            replyOf: { cache.parsed($0, in: pass).reply },
            userIdOf: { name in chat.members.values.first { $0.username == name }?.userId }
        )
        let items = Timeline.items(history.messages, forceHead: { message in
            message.id == unreadId || cache.parsed(message, in: pass).reply != nil
        })
        for item in items {
            switch item.kind {
            case .day(let label):
                rows.append(ChatRow(id: item.id, kind: .day(label)))
                afterDivider = true
            case let .message(message, head):
                if message.id == unreadId {
                    rows.append(ChatRow(id: ChatRow.unreadId, kind: .unread))
                    afterDivider = true
                }
                var model = builder.model(message, head: head, afterDivider: afterDivider, reactions: history.reactions[message.id] ?? [])
                model.highlighted = acting?.id == message.id
                model.flashed = flashId == message.id
                model.nudge = nudged.contains(message.id)
                rows.append(ChatRow(id: message.id, kind: .message(model)))
                afterDivider = false
            }
        }
        rows.reverse()
        if history.loadingOlder {
            rows.append(ChatRow(id: "older", kind: .loadingOlder))
        } else if history.olderFailed {
            rows.append(ChatRow(id: "older", kind: .olderFailed))
        } else if !history.hasMore, history.firstPage == .loaded {
            if isThread {
                // A thread begins with the message it started from, as it reads in the channel.
                if let starter {
                    var model = starter.map { builder.model($0, head: true, afterDivider: true, reactions: chat.reactions(of: $0)) }
                    model?.thread = nil
                    model?.interactive = false
                    model?.nudge = false
                    rows.append(ChatRow(id: "starter", kind: .starter(model)))
                }
            } else {
                // Said once the server has said there is nothing older.
                rows.append(ChatRow(id: "start", kind: .start(channelName)))
            }
        }
        return rows
    }
}

/// "Opening plan.pdf" or "Copied", over the list for a moment, as the desktop's chat notice
/// (pins/ChatNotice.tsx, `.chat-notice-text`).
private struct Pill: View {
    let text: String
    var spinning = false
    /// Going: back up under the chat's top edge, its opacity riding along.
    var leaving = false
    /// Arrived: down from under the chat's top edge (its height and its gap) once it's there.
    @State private var arrived = false

    var body: some View {
        let shown = arrived && !leaving
        HStack(spacing: 8) {
            if spinning { ProgressView().controlSize(.small).tint(Theme.textSecondary) }
            Text(text)
                .type(.sm)
                .foregroundStyle(Theme.textPrimary)
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .padding(.horizontal, 14)
        .frame(height: 36)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMedium).fill(Theme.bgTertiary))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMedium).strokeBorder(Theme.border))
        .offset(y: shown ? 0 : -Motion.travel(Motion.Travel.toast))
        .opacity(shown ? 1 : 0)
        .onAppear { withAnimation(Motion.enter) { arrived = true } }
        .padding(.horizontal, 32)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.updatesFrequently)
    }
}
