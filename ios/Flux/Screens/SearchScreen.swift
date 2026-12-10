import FluxChat
import FluxProtocol
import SwiftUI

/// Search across the community's channels, over everything (a swipe from the left edge or the
/// back arrow closes it): the server's full-text search, newest first, as you type, with the
/// desktop's filters (SearchBar.tsx): from a person, mentioning one, in a channel, having a link,
/// image, video, sound or file, and before, on or after a day. Typing "from:" and the like offers
/// what it could be, as the desktop's field does; a bare name shows that person's messages and the
/// ones mentioning them. The bar over the results says how many there are and what for; each
/// result opens its channel at the message, marked for a moment.
struct SearchScreen: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(Navigator.self) private var nav
    @State private var query = ""
    @State private var filters = SearchFilters()
    @State private var results: [Message] = []
    @State private var phase = Phase.idle
    /// The filter being chosen from a chip: its list or its calendar.
    @State private var choosing: SearchFilters.Key?
    @FocusState private var focused: Bool

    enum Phase: Equatable {
        case idle
        case searching
        case done
        case failed
    }

    /// What runs: the text and the filters together.
    private struct Asked: Equatable {
        let text: String
        let filters: SearchFilters
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            chips
            if let trigger = SearchText.trigger(query) {
                suggestions(trigger)
            } else {
                if phase == .done || !results.isEmpty {
                    banner
                }
                content.frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Theme.bgPrimary)
        // A swipe in from the left edge goes back, as a pushed screen's does.
        .overlay(alignment: .leading) {
            Color.clear
                .frame(width: 20)
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 12).onEnded { drag in
                    if drag.translation.width > 60 { close() }
                })
        }
        .task(id: Asked(text: SearchText.trigger(query) == nil ? query : SearchText.dropTrigger(query), filters: filters)) { await search() }
        .sheet(item: $choosing) { key in
            FilterPicker(key: key, filters: $filters)
        }
        .onAppear {
            #if DEBUG
            if query.isEmpty, let text = UserDefaults.standard.string(forKey: "FluxSearch") { query = text }
            #endif
            focused = query.isEmpty
        }
    }

    private func close() {
        focused = false
        withAnimation(Navigator.slide) { nav.searching = false }
    }

    private var header: some View {
        HStack(spacing: 4) {
            Button(action: close) { IconView(icon: .back, size: 20) }
                .buttonStyle(IconButtonStyle())
                .accessibilityLabel("Back")
                .accessibilityIdentifier("search-back")
            HStack(spacing: 8) {
                IconView(icon: .search, size: 16).foregroundStyle(Theme.textMuted)
                TextField("", text: $query, prompt: Text("Search").foregroundStyle(Theme.textMuted))
                    .type(.md)
                    .foregroundStyle(Theme.textPrimary)
                    .tint(Theme.accent)
                    .focused($focused)
                    .submitLabel(.search)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    // The desktop field's aria-label (SearchBar.tsx); "Search" is only its placeholder.
                    .accessibilityLabel("Search messages")
                    .accessibilityIdentifier("search-field")
                if !query.isEmpty || !filters.isEmpty {
                    Button {
                        query = ""
                        filters = SearchFilters()
                    } label: {
                        IconView(icon: .close, size: 14)
                            .foregroundStyle(Theme.textSecondary)
                            .frame(width: 32, height: 32)
                            .contentShape(Rectangle())
                    }
                    // "Clear search" once a search has come back, as the desktop's says once it has results.
                    .accessibilityLabel(phase == .done || !results.isEmpty ? "Clear search" : "Clear")
                }
            }
            .padding(.leading, 12)
            .frame(minHeight: 36)
            // The desktop's search field: radius-sm (search-bar.css).
            .background(RoundedRectangle(cornerRadius: Theme.radiusSmall).fill(Theme.bgInput))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(focused ? Theme.accentLine : Theme.border))
        }
        .padding(.leading, 4)
        .padding(.trailing, 12)
        .frame(minHeight: Theme.headerHeight)
    }

    /// The filters set, as tags that come off with a tap, then the ones to add.
    private var chips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(filters.tags, id: \.key) { tag in
                    Button { filters.remove(tag.key) } label: {
                        // search-bar.css `.search-tag`: "from:" in the accent and the value in the
                        // text color on the accent tint, a 4-point corner and no outline, its remove
                        // mark last. It is 24 tall (the desktop's 20, as the phone's field is 36 to
                        // its 28); a tap anywhere in the row's 32 takes it off.
                        HStack(spacing: 4) {
                            Text("\(tag.key.keyword):").type(.xs).foregroundStyle(Theme.accent)
                            Text(tag.value).type(.xs, .medium).foregroundStyle(Theme.textPrimary).lineLimit(1)
                            IconView(icon: .close, size: 12)
                                .foregroundStyle(Theme.textSecondary)
                                .frame(width: 16, height: 16)
                        }
                        .padding(.leading, 6)
                        .padding(.trailing, 2)
                        .frame(minHeight: 24)
                        .background(RoundedRectangle(cornerRadius: Theme.radiusXS).fill(Theme.accentSoft))
                        .frame(minHeight: 32)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Remove \(tag.key.keyword) filter")
                    .accessibilityValue(tag.value)
                    .accessibilityIdentifier("filter-tag-\(tag.key.keyword)")
                }
                ForEach(addable, id: \.self) { key in
                    Button { choosing = key } label: {
                        HStack(spacing: 4) {
                            IconView(icon: icon(key), size: 14)
                            Text(chipLabel(key)).type(.sm, .medium)
                        }
                        .foregroundStyle(Theme.textSecondary)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 32)
                        .overlay(Capsule().strokeBorder(Theme.border))
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(key.label)
                    .accessibilityIdentifier("filter-\(key.keyword)")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }

    /// The filters still to add: one chip for the three dates, which share a calendar.
    private var addable: [SearchFilters.Key] {
        let unused = filters.unused
        var keys = unused.filter { !$0.isDate }
        if filters.before == nil, filters.on == nil, filters.after == nil { keys.append(.on) }
        return keys
    }

    /// The desktop's names for the filters (MODE_LABELS); the three dates share one chip here.
    private func chipLabel(_ key: SearchFilters.Key) -> String {
        key.isDate ? "Date" : key.modeLabel
    }

    /// The desktop's icons for the filters (SearchFilterDropdown.tsx FILTER_OPTIONS).
    private func icon(_ key: SearchFilters.Key) -> Icon {
        switch key {
        case .from: .user
        case .mentions: .mention
        case .in: .channelStart
        case .has: .attach
        case .before, .on, .after: .calendar
        }
    }

    /// While "from:ma" or the like is typed at the end: what it could be (SearchFilterDropdown.tsx).
    private func suggestions(_ trigger: (key: SearchFilters.Key, partial: String)) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                Text(trigger.key.modeLabel).type(.label).foregroundStyle(Theme.textMuted).padding(.horizontal, 16).padding(.vertical, 8)
                switch trigger.key {
                case .from, .mentions:
                    let people = SearchText.members(matching: trigger.partial, among: Array(chat.members.values))
                    if people.isEmpty { emptySuggestion("Nobody matches") }
                    ForEach(people) { member in
                        suggestionRow(member.displayName, detail: member.nickname == nil ? nil : member.username,
                                      leading: AnyView(Avatar(name: member.displayName, url: member.image, size: 24))) {
                            apply(trigger.key, person: member)
                        }
                    }
                case .in:
                    let channels = chat.channels.filter { $0.type == .text && (trigger.partial.isEmpty || $0.name.lowercased().contains(trigger.partial.lowercased())) }
                    if channels.isEmpty { emptySuggestion("No channels match") }
                    ForEach(channels.prefix(8)) { channel in
                        suggestionRow(channel.name, leading: AnyView(IconView(icon: .channelStart, size: 18).foregroundStyle(Theme.textSecondary))) {
                            filters.place = .init(id: channel.id, name: channel.name)
                            query = SearchText.dropTrigger(query)
                        }
                    }
                case .has:
                    ForEach(SearchFilters.kinds.filter { trigger.partial.isEmpty || $0.value.hasPrefix(trigger.partial.lowercased()) }, id: \.value) { kind in
                        suggestionRow(kind.label, detail: "has:\(kind.value)", leading: AnyView(IconView(icon: SearchFilters.icon(kind: kind.value), size: 18).foregroundStyle(Theme.textSecondary))) {
                            filters.has = kind.value
                            query = SearchText.dropTrigger(query)
                        }
                    }
                case .before, .on, .after:
                    suggestionRow("Choose a day", leading: AnyView(IconView(icon: .calendar, size: 18).foregroundStyle(Theme.textSecondary))) {
                        query = SearchText.dropTrigger(query)
                        choosing = trigger.key
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    }

    private func apply(_ key: SearchFilters.Key, person member: Member) {
        let person = SearchFilters.Person(member)
        if key == .from { filters.from = person } else { filters.mentions = person }
        query = SearchText.dropTrigger(query)
    }

    /// search-bar.css `.search-popover-empty`: small and muted.
    private func emptySuggestion(_ text: String) -> some View {
        Text(text).type(.sm).foregroundStyle(Theme.textMuted).padding(16)
    }

    /// A row as the desktop's suggestions draw one (`.suggest-row`): regular weight.
    private func suggestionRow(_ title: String, detail: String? = nil, leading: AnyView, pick: @escaping () -> Void) -> some View {
        Button(action: pick) {
            HStack(spacing: 12) {
                leading.frame(width: 24)
                Text(title).type(.md).foregroundStyle(Theme.textPrimary)
                if let detail { Text(detail).type(.sm).foregroundStyle(Theme.textMuted) }
                Spacer()
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityIdentifier("search-suggestion-\(title)")
    }

    /// "4 results for from maya, has image", or "No results" once; the words searched for in
    /// straight quotes, as the desktop's SearchResultsBar has them.
    private var banner: some View {
        let words = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let what = (words.isEmpty ? [] : ["\"\(words)\""]) + filters.summary
        return HStack(spacing: 4) {
            Group {
                if results.isEmpty {
                    Text("No results")
                } else {
                    Text("\(Text("\(results.count)").foregroundStyle(Theme.textPrimary).fontWeight(.semibold)) \(results.count == 1 ? "result" : "results")")
                }
            }
            .type(.sm)
            .foregroundStyle(Theme.textSecondary)
            .monospacedDigit()
            if !what.isEmpty {
                Text("for \(what.joined(separator: ", "))")
                    .type(.sm)
                    .foregroundStyle(Theme.textSecondary)
                    .lineLimit(1)
            }
            Spacer()
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 40)
        .background(Theme.bgSecondary)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("search-banner")
    }

    @ViewBuilder
    private var content: some View {
        if !results.isEmpty {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(results) { message in
                        Button { open(message) } label: {
                            ResultRow(message: message, query: query,
                                      mentionsYou: message.senderId != chat.me.id
                                        && Replies.mentionsMe(message.content, username: chat.name(of: chat.me.id), memberNames: chat.memberNames))
                        }
                        .buttonStyle(RowButtonStyle())
                        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
                        .accessibilityHint("Shows it in its channel")
                        .accessibilityIdentifier("result-\(message.id)")
                    }
                }
                .padding(.bottom, 16)
            }
            .scrollDismissesKeyboard(.immediately)
        } else {
            switch phase {
            case .idle:
                // The desktop's tip (SearchFilterDropdown.tsx), without its "Enter searches.": here
                // the search runs as you type.
                note("Type a name to see everything from and about that person.")
            case .searching:
                DelayedSpinner()
            case .done:
                note("Nothing found.")
            case .failed:
                VStack(spacing: 12) {
                    note("Search didn't work. Check your connection and try again.")
                    Button("Try again") { Task { await search(waiting: false) } }
                        .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
                }
            }
        }
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .type(.md)
            .foregroundStyle(Theme.textSecondary)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 32)
    }

    /// Its channel opens at it (a thread's over its channel), marked for a moment.
    private func open(_ message: Message) {
        focused = false
        if let thread = chat.thread(message.channelId), chat.channel(thread.parentChannelId) != nil {
            nav.open(thread.parentChannelId)
            nav.push(thread.id)
        } else {
            nav.open(message.channelId)
        }
        Task { await chat.jump(to: JumpTarget(message)) }
    }

    /// A pause in typing runs the search; each keystroke cancels the one before.
    private func search(waiting: Bool = true) async {
        let text = (SearchText.trigger(query) == nil ? query : SearchText.dropTrigger(query)).trimmingCharacters(in: .whitespacesAndNewlines)
        let asked = filters.query(text)
        guard !asked.isEmpty, let community = chat.community else {
            results = []
            phase = .idle
            return
        }
        if waiting {
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
        }
        phase = .searching
        do {
            let found: [Message]
            if filters.isEmpty, let member = SearchText.member(named: text, among: Array(chat.members.values)) {
                // A bare name: what they sent, and what mentions them (full-text search indexes
                // "@name" as "name").
                async let sent = session.api.search(serverId: community.id, MessageSearch(senderId: member.userId))
                async let mentioning = session.api.search(serverId: community.id, MessageSearch(text: member.username))
                found = SearchText.merged([try await sent, try await mentioning])
            } else {
                found = try await session.api.search(serverId: community.id, asked)
            }
            guard !Task.isCancelled else { return }
            results = found
            phase = .done
        } catch {
            guard !Task.isCancelled else { return }
            results = []
            phase = .failed
        }
    }
}

extension SearchFilters.Key: Identifiable {
    public var id: String { rawValue }
}

fileprivate extension SearchFilters.Key {
    /// The desktop's names for a filter being chosen: SearchFilterDropdown.tsx MODE_LABELS, and
    /// SearchDatePicker.tsx LABELS for the dates.
    var modeLabel: String {
        switch self {
        case .from: "From"
        case .mentions: "Mentions"
        case .in: "In channel"
        case .has: "Has"
        case .before: "Sent before"
        case .on: "Sent on"
        case .after: "Sent after"
        }
    }
}

fileprivate extension SearchFilters {
    /// The desktop's icon for each `has:` kind (SearchFilterDropdown.tsx HAS_OPTIONS).
    static func icon(kind: String) -> Icon {
        switch kind {
        case "link": .link
        case "image": .photo
        case "video": .video
        case "sound": .voice
        default: .fileText
        }
    }
}

/// A filter chosen from its chip: a person, a channel, a kind, or a day before, on or after which.
private struct FilterPicker: View {
    let key: SearchFilters.Key
    @Binding var filters: SearchFilters
    @Environment(ChatStore.self) private var chat
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    @State private var dateKey = SearchFilters.Key.on
    @State private var date = Date()

    var body: some View {
        VStack(spacing: 0) {
            if key.isDate {
                // Titled as the desktop's calendar is: "Sent before", "Sent on" or "Sent after".
                SheetHeader(title: dateKey.modeLabel, action: "Apply", actionId: "date-apply") {
                    filters.setDate(dateKey, SearchText.day(date))
                    dismiss()
                }
                VStack(spacing: 12) {
                    Picker("When", selection: $dateKey) {
                        Text("Before").tag(SearchFilters.Key.before)
                        Text("On").tag(SearchFilters.Key.on)
                        Text("After").tag(SearchFilters.Key.after)
                    }
                    .pickerStyle(.segmented)
                    DatePicker("Day", selection: $date, in: ...Date(), displayedComponents: .date)
                        .datePickerStyle(.graphical)
                        .tint(Theme.accent)
                }
                .padding(16)
                Spacer(minLength: 0)
            } else {
                SheetHeader(title: key.modeLabel)
                if key == .from || key == .mentions {
                    FieldBox(text: $search, prompt: "Find someone", id: "filter-search", icon: .search).padding(16)
                }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) { options }
                }
            }
        }
        .background(Theme.bgSecondary)
        .presentationDetents(key.isDate ? [.large] : [.medium, .large])
        .presentationBackground(Theme.bgSecondary)
    }

    @ViewBuilder
    private var options: some View {
        switch key {
        case .from, .mentions:
            ForEach(SearchText.members(matching: search, among: Array(chat.members.values), limit: .max)) { member in
                row(member.displayName, detail: member.nickname == nil ? nil : member.username) {
                    Avatar(name: member.displayName, url: member.image, size: 28)
                } pick: {
                    let person = SearchFilters.Person(member)
                    if key == .from { filters.from = person } else { filters.mentions = person }
                }
            }
        case .in:
            ForEach(chat.channelRows.filter { $0.channel.type == .text }) { row in
                self.row(row.channel.name) { IconView(icon: .channelStart, size: 18).foregroundStyle(Theme.textSecondary) } pick: {
                    filters.place = .init(id: row.channel.id, name: row.channel.name)
                }
            }
        case .has:
            ForEach(SearchFilters.kinds, id: \.value) { kind in
                row(kind.label, detail: "has:\(kind.value)") { IconView(icon: SearchFilters.icon(kind: kind.value), size: 18).foregroundStyle(Theme.textSecondary) } pick: {
                    filters.has = kind.value
                }
            }
        case .before, .on, .after:
            EmptyView()
        }
    }

    private func row<Leading: View>(_ title: String, detail: String? = nil, @ViewBuilder leading: () -> Leading,
                                    pick: @escaping () -> Void) -> some View {
        Button {
            pick()
            dismiss()
        } label: {
            HStack(spacing: 12) {
                leading().frame(width: 28)
                Text(title).type(.md).foregroundStyle(Theme.textPrimary)
                if let detail { Text(detail).type(.sm).foregroundStyle(Theme.textMuted) }
                Spacer()
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 48)
            .contentShape(Rectangle())
        }
        .buttonStyle(RowButtonStyle())
        .accessibilityIdentifier("filter-option-\(title)")
    }
}

/// A message found (search, mentions): its author's face, name, where and when, then its text as
/// plain words, the words searched for in the selection tint.
struct ResultRow: View {
    let message: Message
    var query = ""
    /// It mentions you: the mention bar and tint.
    var mentionsYou = false
    @Environment(ChatStore.self) private var chat

    var body: some View {
        let author = chat.displayName(of: message.senderId)
        let when = shortDateTime(message.createdAt)
        let reply = Replies.parse(message.content, memberNames: chat.memberNames).reply
        VStack(alignment: .leading, spacing: 2) {
            if let reply {
                ReplyLine(reply: reply, name: chat.displayName(username: reply.author),
                          avatar: chat.members.values.first { $0.username == reply.author }?.image)
            }
        HStack(alignment: .top, spacing: Metrics.avatarGap) {
            Avatar(name: author, url: chat.image(of: message.senderId), size: Metrics.messageAvatar)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 2) {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) { header(author, when) }
                    VStack(alignment: .leading, spacing: 0) { header(author, when) }
                }
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    if message.poll != nil {
                        IconView(icon: .poll, size: 14).foregroundStyle(Theme.textMuted).accessibilityLabel("Poll")
                    }
                    Text(highlighted)
                        .type(.lg)
                        .foregroundStyle(Theme.textPrimary)
                        .lineLimit(6)
                        .multilineTextAlignment(.leading)
                }
                if !message.attachments.isEmpty, !message.content.trimmingCharacters(in: .whitespaces).isEmpty {
                    Text(message.attachments.map(\.filename).joined(separator: ", "))
                        .type(.sm)
                        .foregroundStyle(Theme.textSecondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            if mentionsYou {
                Theme.mentionSoft.overlay(alignment: .leading) { Theme.mention.frame(width: 2) }
            }
        }
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private func header(_ author: String, _ when: String) -> some View {
        Text(author)
            .type(.lg, .semibold)
            .foregroundStyle(Theme.textPrimary)
            .lineLimit(1)
        Text(place)
            .type(.xs, .medium)
            .foregroundStyle(Theme.textSecondary)
            .lineLimit(1)
        Text(when)
            .type(.xs)
            .monospacedDigit()
            .foregroundStyle(Theme.textMuted)
            .lineLimit(1)
    }

    /// "in general", or in a thread's name.
    private var place: String {
        chat.placeName(message.channelId).map { "in \($0)" } ?? ""
    }

    private var highlighted: AttributedString {
        var text = AttributedString(NotificationText.body(of: message, memberNames: chat.memberNames))
        // Mentions as the message draws them: yours in the mention blue, anyone else's in the accent.
        let me = chat.name(of: chat.me.id).lowercased()
        let source = String(text.characters)
        for match in source.matches(of: /@([A-Za-z0-9_-]+)/) {
            let name = String(match.output.1)
            let yours = [me, "everyone", "here"].contains(name.lowercased())
            guard yours || chat.memberNames.contains(name) else { continue }
            let lower = text.index(text.startIndex, offsetByCharacters: source.distance(from: source.startIndex, to: match.range.lowerBound))
            let range = lower..<text.index(lower, offsetByCharacters: source[match.range].count)
            text[range].foregroundColor = yours ? Theme.mention : Theme.accent
            text[range].backgroundColor = yours ? Theme.mention.opacity(0.18) : Theme.accentSoft
            text[range].font = Inter.font(TypeStep.lg.size, .medium)
        }
        // The words that start with the query's, as the server matched them (searchHighlight.ts).
        let plain = String(text.characters)
        for range in SearchTerms.matches(in: plain, terms: SearchTerms.terms(query)) {
            let lower = text.index(text.startIndex, offsetByCharacters: plain.distance(from: plain.startIndex, to: range.lowerBound))
            let upper = text.index(lower, offsetByCharacters: plain[range].count)
            text[lower..<upper].backgroundColor = Theme.selection
        }
        return text
    }
}

/// "Dec 9, 2026, 1:07 AM", where nothing else gives the day (a search result, the message a
/// forward sends): the desktop's `formatShortDateTime`. Empty for a time the server didn't write.
func shortDateTime(_ createdAt: String) -> String {
    Timestamp.parse(createdAt).map {
        "\($0.formatted(.dateTime.month(.abbreviated).day().year())), \($0.formatted(date: .omitted, time: .shortened))"
    } ?? ""
}

/// "Today at 3:41 PM", "Yesterday at 9:02 AM", or "10/26/2022": the desktop's `footerTime`.
func relativeTime(_ date: Date) -> String {
    let calendar = Calendar.current
    let clock = date.formatted(date: .omitted, time: .shortened)
    if calendar.isDateInToday(date) { return "Today at \(clock)" }
    if calendar.isDateInYesterday(date) { return "Yesterday at \(clock)" }
    return date.formatted(date: .numeric, time: .omitted)
}
