import FluxChat
import FluxProtocol
import SwiftUI
import UIKit

/// The signed-in app: Home, which is the chat, and over it the screens a tap opens, pushed full
/// width (a thread, your mentions, the direct messages and a conversation, You), back by the
/// header's chevron or a swipe from the left edge. Search, a person's card and a room's sheet open
/// over all of it.
struct HomeShell: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @State private var nav = Navigator()
    @State private var placed = false
    /// The direct messages in a sheet over Home (`-FluxMessagesAs sheet`, for the DM tests).
    @State private var messagesSheet = false

    var body: some View {
        @Bindable var nav = nav
        NavigationStack(path: $nav.path) {
            HomeScreen()
                .toolbar(.hidden, for: .navigationBar)
                .navigationDestination(for: Navigator.Route.self) { route in
                    destination(route)
                        .toolbar(.hidden, for: .navigationBar)
                }
        }
        .overlay {
            if nav.searching {
                // In from the right as a push comes, back out to the right however it closes
                // (back, the swipe, a result opening).
                SearchScreen()
                    .transition(AnyTransition.move(edge: .trailing).animation(Motion.push))
            }
        }
        .background(Theme.bgPrimary)
        .sheet(item: Binding(get: { nav.person.map(PersonID.init) }, set: { nav.person = $0?.id })) { person in
            ProfileSheet(userId: person.id)
        }
        .sheet(item: Binding(get: { nav.room.map(PersonID.init) }, set: { nav.room = $0?.id })) { room in
            RoomSheet(roomId: room.id)
        }
        .sheet(isPresented: $messagesSheet) { MessagesScreen(presentation: .sheet) }
        // A person's and a channel's actions (You, Admin), over everything.
        .youActions()
        // The call's streams, music and sounds (Screens/Room).
        .roomOverlays(session.call.media)
        // The DM keys' dialogs: a changed password, a key change, putting the keys back.
        .modifier(DMKeyDialogs())
        // Outside the sheets, so what they hold has it too.
        .environment(nav)
        // Join, from a room's sheet, the people or the channel menu: into the call, the sheet
        // closing for it.
        .onChange(of: nav.joining) { _, room in
            guard let room else { return }
            nav.joining = nil
            nav.room = nil
            session.call.join(room)
        }
        .onAppear { nav.chat = chat }
        .onChange(of: chat.channels.count, initial: true) { placeOnce() }
        // Home's channel gone (deleted, or out of reach): the first one in its place.
        .onChange(of: chat.channels.map(\.id)) { _, ids in
            if let channel = nav.channel, !ids.contains(channel) { nav.channel = Self.first(in: chat) }
        }
        // A tapped notification opens its channel (its thread over it), or its conversation.
        .onChange(of: PushCenter.shared.requested, initial: true) { _, requested in
            guard let requested else { return }
            PushCenter.shared.requested = nil
            nav.chat = chat
            nav.person = nil
            nav.room = nil
            messagesSheet = false
            if session.dms.conversation(requested) != nil || PushCenter.shared.dmIds.contains(requested) {
                nav.showDM(requested)
            } else {
                nav.open(requested)
            }
        }
    }

    @ViewBuilder
    private func destination(_ route: Navigator.Route) -> some View {
        switch route {
        case .channel(let id):
            ChatScreen(channelId: id).id(id)
        case .newThread(let message):
            NewThreadScreen(starter: message).id("new-\(message.id)")
        case .mentions:
            MentionsScreen()
        case .dm(let id):
            DMChatScreen(dmChannelId: id).id("dm-\(id)")
        case .messages:
            MessagesScreen()
        case .you:
            YouTab()
        }
    }

    // MARK: Where it opens

    /// Once the channels are in: the channel Home showed last, else the first.
    private func placeOnce() {
        guard !placed, chat.state == .loaded, !chat.channels.isEmpty else { return }
        placed = true
        nav.chat = chat
        if nav.channel == nil {
            let last = UserDefaults.standard.string(forKey: Navigator.lastChannelKey)
            nav.channel = last.flatMap { chat.channel($0) }.map(\.id) ?? Self.first(in: chat)
        }
        #if DEBUG
        debugOpen()
        #endif
    }

    /// The first text channel, in the sidebar's order.
    static func first(in chat: ChatStore) -> String? {
        chat.channelRows.first { $0.channel.type == .text }?.channel.id
    }

    #if DEBUG
    /// For looking at screens: `-FluxOpen <channel or thread>`, `-FluxTab messages|you` (pushed
    /// over Home), `-FluxMessagesAs pushed|sheet` (the direct messages pushed, or in a sheet),
    /// `-FluxMentions YES`, `-FluxSearch <text>`, `-FluxPerson <name>` (their card), `-FluxRoom
    /// <name>` (a room's sheet), `-FluxJoin <name>` (its call); on Home, `-FluxMenu YES` (the
    /// channel menu) and `-FluxPeople YES` (the people sheet); `-FluxStage <count>[,stream][,states]`
    /// (the call's stage with made-up people, StageFixture.swift).
    private func debugOpen() {
        let defaults = UserDefaults.standard
        if let name = defaults.string(forKey: "FluxOpen") {
            if let channel = chat.channels.first(where: { $0.name == name }) {
                nav.open(channel.id)
            } else if let thread = chat.threads.values.first(where: { $0.name == name }) {
                nav.open(thread.id)
            }
        }
        switch defaults.string(forKey: "FluxMessagesAs") {
        case "pushed": nav.showMessages()
        case "sheet": messagesSheet = true
        default:
            switch defaults.string(forKey: "FluxTab") {
            case "messages": nav.showMessages()
            case "you": nav.showYou()
            default: break
            }
        }
        if defaults.bool(forKey: "FluxMentions") { nav.showMentions() }
        if defaults.string(forKey: "FluxSearch") != nil { nav.searching = true }
        if let name = defaults.string(forKey: "FluxPerson") {
            nav.person = chat.members.values.first { $0.username == name }?.userId
        }
        if let name = defaults.string(forKey: "FluxRoom") {
            nav.room = chat.rooms.first { $0.name == name }?.id
        }
        if let name = defaults.string(forKey: "FluxJoin") {
            nav.joining = chat.rooms.first { $0.name == name }?.id
        }
        // The call's stage with made-up people (StageFixture.swift), in the room's sheet.
        if let fixture = StageFixture.fromLaunchArguments() {
            StageFixture.current = fixture
            session.call.media.panel = .voice
        }
    }
    #endif
}

/// A swipe from the left edge goes back, as on any iPhone screen, though the screens draw their
/// own headers in place of the navigation bar.
extension UINavigationController: @retroactive UIGestureRecognizerDelegate {
    override open func viewDidLoad() {
        super.viewDidLoad()
        interactivePopGestureRecognizer?.delegate = self
    }

    public func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        viewControllers.count > 1
    }
}
