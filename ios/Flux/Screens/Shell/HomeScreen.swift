import FluxChat
import FluxProtocol
import SwiftUI

/// Home is the chat. At the top, how many others are on, with your mentions, search, the direct
/// messages and you; under it everyone's face (a ring while they're in a room, their status dot
/// always), then the channel bar: the channel's name, which drops the channel menu, its threads and
/// pins, and the room people are in now. The call you're in hangs under it, then the channel's
/// conversation.
struct HomeScreen: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(Navigator.self) private var nav
    /// The channel menu, dropped from the channel bar's name.
    @State private var switching = false
    @State private var showingPeople = false

    var body: some View {
        let people = MemberEntry.ordered(chat).filter { !$0.isMe }
        VStack(spacing: 0) {
            VStack(spacing: 0) {
                TopRow(online: people.filter(\.online).count)
                FacesRow(people: people) {
                    setSwitching(false)
                    showingPeople = true
                }
                .equatable()
                ChannelBar(channelId: nav.channel, menuOpen: switching) { setSwitching(!switching) }
            }
            // Over the call bar, and the call bar over the conversation: it slides in from under the
            // channel bar's edge and back under it, never across the bars above.
            .background(Theme.bgPrimary.ignoresSafeArea(edges: .top))
            .zIndex(2)
            // The call you're in, between the channel bar and the conversation.
            CallBar(call: session.call, edge: .top).zIndex(1)
            ZStack(alignment: .top) {
                // A container of its own (a Group would hand the clip to each chat, under the
                // transition, so the arriving one would slide over the channel bar).
                ZStack {
                    if let channel = nav.channel {
                        // A channel further down the list rises 32 points in from below, one
                        // further up comes down from above; the one it replaces goes at once.
                        ChatScreen(channelId: channel, embedded: true)
                            .equatable()
                            .id(channel)
                            .transition(.channelSwap)
                    } else {
                        loading
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                // The chat sliding in keeps to the conversation's own space.
                .clipped()
                // The channel menu stays in place, shown and hidden: making its rows (each with its
                // own menu) and taking them down again cost a late frame each way, every time it
                // opened and closed. Hidden, nothing in it can be touched or read out.
                if let channel = nav.channel {
                    Theme.scrim
                        .ignoresSafeArea(edges: .bottom)
                        .onTapGesture { setSwitching(false) }
                        .opacity(switching ? 1 : 0)
                        .allowsHitTesting(switching)
                        .accessibilityHidden(true)
                    // It drops from the channel bar as a menu does: down 6 points from it and up
                    // from 0.97 there, its opacity riding along (Design/Motion.swift).
                    ChannelSwitcher(current: channel, open: switching) { setSwitching(false) }
                        .padding(.top, 6)
                        .padding(.bottom, 24)
                        .scaleEffect(switching || Motion.reduced ? 1 : Motion.menuScale, anchor: .top)
                        .offset(y: switching ? 0 : -Motion.travel(Motion.Travel.menu))
                        .opacity(switching ? 1 : 0)
                        .allowsHitTesting(switching)
                        .accessibilityHidden(!switching)
                }
            }
        }
        .background(Theme.bgPrimary)
        .sheet(isPresented: $showingPeople) { PeopleSheet() }
        #if DEBUG
        // For looking at screens: the channel menu (`-FluxMenu YES`) or the people sheet
        // (`-FluxPeople YES`), once.
        .task(id: nav.channel) {
            guard nav.channel != nil, !Self.openedDebugPanel else { return }
            Self.openedDebugPanel = true
            try? await Task.sleep(for: .milliseconds(600))
            if UserDefaults.standard.bool(forKey: "FluxMenu") { setSwitching(true) }
            if UserDefaults.standard.bool(forKey: "FluxPeople") { showingPeople = true }
        }
        #endif
    }

    #if DEBUG
    @MainActor private static var openedDebugPanel = false
    #endif

    /// Before the channels are in: what is wrong, or that they're coming.
    @ViewBuilder
    private var loading: some View {
        switch chat.state {
        case .failed(let message):
            VStack(spacing: 12) {
                Text(message).type(.md).foregroundStyle(Theme.textSecondary)
                Button("Retry") { Task { await chat.load() } }
                    .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
            }
        case .loaded where chat.channels.contains(where: { $0.type == .text }) == false:
            Text("No channels yet.").type(.md).foregroundStyle(Theme.textMuted)
        default:
            DelayedSpinner()
        }
    }

    /// Drops the channel menu or takes it back up; the keyboard goes while it is down.
    private func setSwitching(_ open: Bool) {
        if open {
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        }
        withAnimation(open ? Motion.enterSmall : Motion.exitSmall) { switching = open }
    }
}

// MARK: - The top row

/// How many others are on, then your mentions (with how many wait), search, the direct messages
/// (with how many are unread) and your own face with your status, which opens You.
private struct TopRow: View {
    let online: Int
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(Navigator.self) private var nav

    var body: some View {
        HStack(spacing: 0) {
            Text("Online · \(online)")
                .type(size: 11.5, leading: 14, .semibold, tracking: 0.06, uppercase: true)
                .foregroundStyle(Theme.textMuted)
                // Its count rolls up as someone comes on, down as someone goes.
                .rolling(online)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("online-count")
            Spacer(minLength: 8)
            Button { nav.showMentions() } label: {
                IconView(icon: .mention, size: 21)
                    .frame(width: 40, height: 44)
                    .overlay(alignment: .topTrailing) {
                        if mentions > 0 {
                            Badge(count: mentions, tone: .mention).offset(y: 4).transition(.pop)
                        }
                    }
            }
            .buttonStyle(HeaderIconStyle())
            .accessibilityLabel(mentions > 0 ? "Mentions, \(mentions) new" : "Mentions")
            .accessibilityIdentifier("home-mentions")
            Button { nav.searching = true } label: {
                IconView(icon: .search, size: 20).frame(width: 40, height: 44)
            }
            .buttonStyle(HeaderIconStyle())
            .accessibilityLabel("Search")
            .accessibilityIdentifier("search")
            Button { nav.showMessages() } label: {
                IconView(icon: .directMessages, size: 21)
                    .frame(width: 40, height: 44)
                    .overlay(alignment: .topTrailing) {
                        if unreadDMs > 0 {
                            Badge(count: unreadDMs, tone: .mention).offset(y: 4).transition(.pop)
                        }
                    }
            }
            .buttonStyle(HeaderIconStyle())
            .accessibilityLabel(unreadDMs > 0 ? "Messages, \(unreadDMs) unread" : "Messages")
            .accessibilityIdentifier("messages")
            Button { nav.showYou() } label: {
                Avatar(name: chat.name(of: chat.me.id), url: chat.image(of: chat.me.id), size: 28,
                       status: chat.myStatus == "invisible" ? nil : chat.myStatus)
                    .frame(width: 40, height: 44)
            }
            .buttonStyle(HeaderIconStyle())
            .accessibilityLabel("You, \(Avatar.statusLabel(chat.myStatus))")
            .accessibilityIdentifier("you")
        }
        .padding(.leading, 16)
        .padding(.trailing, 6)
        .frame(height: 44)
    }

    private var mentions: Int {
        chat.readStates.values.reduce(0) { $0 + $1.mentions }
    }

    private var unreadDMs: Int { session.dms.unreadTotal }
}

/// A header's icon: secondary at rest, dimmer while pressed.
private struct HeaderIconStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(Theme.textSecondary)
            .opacity(configuration.isPressed ? 0.6 : 1)
            .contentShape(Rectangle())
    }
}

// MARK: - Faces

/// Everyone else's face, sideways: the people in a room first (the desktop's speaking ring around
/// them while they're in it), then online, idle and do not disturb, offline last and faded; each
/// keeps its status dot. A face opens their card, a long press what you may do to them; the
/// chevron opens everyone, in the people sheet.
private struct FacesRow: View, Equatable {
    let people: [MemberEntry]
    let showEveryone: () -> Void

    /// Redrawn when the people change, not each time Home redraws (its menu opening and closing,
    /// a channel swapping in).
    nonisolated static func == (lhs: FacesRow, rhs: FacesRow) -> Bool { lhs.people == rhs.people }

    var body: some View {
        HStack(spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 12) {
                    // Each face is made by FaceButton's own init, not a closure of this body:
                    // SwiftUI may make a list's items on its render thread while something
                    // animates, and a closure of a view's body traps there (ChannelList.swift).
                    ForEach(people, content: FaceButton.init)
                }
                .padding(.leading, 16)
                .padding(.trailing, 8)
                .padding(.top, 6)
                .padding(.bottom, 14)
                // Someone coming on or going into a room slides to their place as the others
                // make room; a new face scales up into its slot, a leaving one sinks out.
                .animation(Motion.move, value: people)
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("faces")
            Button(action: showEveryone) {
                IconView(icon: .chevronRight, size: 14)
                    .foregroundStyle(Theme.textMuted)
                    .frame(width: 36, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.trailing, 6)
            .padding(.bottom, 8)
            .accessibilityLabel("\(people.filter(\.online).count) online, show everyone")
            .accessibilityIdentifier("people")
        }
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }

    static let size: CGFloat = 38
}

/// One face in Home's row: a tap opens their card, a long press what you may do to them.
private struct FaceButton: View {
    let person: MemberEntry
    @Environment(Navigator.self) private var nav

    /// Made off the main actor when SwiftUI makes the row's items there (FacesRow).
    nonisolated init(_ person: MemberEntry) {
        self.person = person
    }

    var body: some View {
        Button { nav.person = person.id } label: {
            Avatar(name: person.member.displayName, url: person.member.image, size: FacesRow.size, status: person.dot)
                .opacity(person.online ? 1 : 0.55)
                .speakingRing(person.room != nil, size: FacesRow.size)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .personActions(person.id)
        .accessibilityLabel(person.member.displayName)
        .accessibilityValue(person.room.map { "In \($0), \(Avatar.statusLabel(person.status))" } ?? person.detail)
        .accessibilityIdentifier("face-\(person.member.username)")
        .transition(.face)
    }
}

extension View {
    /// The desktop's speaking ring (Avatar.css `.ui-avatar-ring`): 2 in the speaking color, a gap
    /// of 5% of the face (1.5 to 3) out from it, taking no room of its own. Here it says someone is
    /// in a room: it grows onto the face as they go in, and shrinks off it as they leave.
    func speakingRing(_ on: Bool, size: CGFloat) -> some View {
        let gap = min(max(1.5, size * 0.05), 3)
        return overlay {
            if on {
                Circle()
                    .strokeBorder(Theme.accent, lineWidth: 2)
                    .padding(-(gap + 2))
                    .transition(.grow)
                    .accessibilityHidden(true)
            }
        }
    }
}

// MARK: - The channel bar

/// The channel's name in bold with its chevron, which drops the channel menu (a blue dot after it
/// while another channel has something new); on the right, the room people are in now, the
/// busiest when several are, which opens its sheet.
private struct ChannelBar: View {
    let channelId: String?
    let menuOpen: Bool
    let toggleMenu: () -> Void
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav

    var body: some View {
        let name = channelId.flatMap { chat.channel($0)?.name } ?? ""
        HStack(spacing: 10) {
            Button(action: toggleMenu) {
                HStack(spacing: 6) {
                    Text(name)
                        .type(size: 18, leading: 22, .bold)
                        .foregroundStyle(Theme.textPrimary)
                        .lineLimit(1)
                    IconView(icon: .chevronDown, size: 14)
                        .foregroundStyle(menuOpen ? Theme.textPrimary : Theme.textSecondary)
                        .rotationEffect(.degrees(menuOpen ? 180 : 0))
                    if newElsewhere {
                        Circle().fill(Theme.mention).frame(width: 8, height: 8).padding(.leading, 2)
                            .transition(.pop)
                    }
                }
                .frame(height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .layoutPriority(1)
            .accessibilityLabel(name)
            .accessibilityValue(newElsewhere ? "Unread elsewhere" : "")
            .accessibilityHint("Switch channel")
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("channel-menu")
            Spacer(minLength: 0)
            // The channel's threads and pins, as the desktop's channel header has them.
            if let channelId {
                ChatHeaderExtras(channelId: channelId, isThread: false,
                                 showThreads: { nav.chatPanel = .threads }, showPins: { nav.chatPanel = .pins },
                                 rename: {}, delete: {})
                    .padding(.trailing, busiest == nil ? -8 : -6)
            }
            if let room = busiest {
                // In from the screen's edge as a room goes live, the threads and pins sliding aside
                // for it on the same spring; back out to the edge as it empties. Another room
                // taking its place slides in for it.
                LiveChip(room: room, people: chat.voiceStates[room.id] ?? [])
                    .id(room.id)
                    .transition(.edge(.trailing, enter: Motion.move, exit: Motion.move))
            }
        }
        // The threads and pins slide aside for the chip, and back.
        .animation(Motion.move, value: busiest?.id)
        .padding(.leading, 16)
        .padding(.trailing, 12)
        .frame(height: 48)
        .overlay(alignment: .bottom) { Theme.border.frame(height: 1) }
    }

    /// Something unread in another channel or thread, not muted.
    private var newElsewhere: Bool {
        chat.readStates.values.contains { state in
            guard state.channelId != channelId, state.unread || state.mentions > 0 else { return false }
            let channel = chat.channel(state.channelId) ?? chat.thread(state.channelId).flatMap { chat.channel($0.parentChannelId) }
            guard let channel else { return false }
            return state.mentions > 0 || !chat.isMuted(channel)
        }
    }

    /// The room with the most people in it, the sidebar's first of those tied.
    private var busiest: Channel? {
        chat.rooms
            .filter { !(chat.voiceStates[$0.id] ?? []).isEmpty }
            .max { (chat.voiceStates[$0.id]?.count ?? 0) < (chat.voiceStates[$1.id]?.count ?? 0) }
    }
}

/// The live room, small and green: its mark, its name and up to three faces. A tap opens its
/// sheet, with Join and the other rooms people are in.
private struct LiveChip: View {
    let room: Channel
    let people: [VoiceParticipant]
    @Environment(ChatStore.self) private var chat
    @Environment(Navigator.self) private var nav

    /// The online green mixed into the page: 6% for the chip, 18% for its edge.
    static let fill = Color(hex: 0x0C1713)
    static let line = Color(hex: 0x16352A)

    var body: some View {
        Button { nav.room = room.id } label: {
            HStack(spacing: 6) {
                IconView(icon: .voice, size: 13)
                Text(room.name)
                    .type(size: 12.5, leading: 16, .semibold)
                    .lineLimit(1)
                FacePile(people: people, size: 20, surface: Self.fill)
                    .padding(.leading, 2)
            }
            .foregroundStyle(Theme.statusOnline)
            .padding(.leading, 10)
            .padding(.trailing, 6)
            .frame(height: 32)
            .background(Capsule().fill(Self.fill))
            .overlay(Capsule().strokeBorder(Self.line))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(room.name): \(people.map { chat.displayName(of: $0.userId) }.joined(separator: ", "))")
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("live-\(room.name)")
    }
}
