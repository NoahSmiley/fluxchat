import FluxChat
import FluxProtocol
import SwiftUI
import UIKit

/// The signed-in app: Home, Messages and You on the bar, and over Home the screens a tap opens,
/// pushed full width (a channel, a thread, your mentions), back by the header's chevron or a
/// swipe from the left edge. Search, a person's card and a room's sheet open over all of it.
struct HomeShell: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @State private var nav = Navigator()
    @State private var placed = false

    var body: some View {
        @Bindable var nav = nav
        NavigationStack(path: $nav.path) {
            root
                .toolbar(.hidden, for: .navigationBar)
                .navigationDestination(for: Navigator.Route.self) { route in
                    destination(route)
                        .toolbar(.hidden, for: .navigationBar)
                }
        }
        .overlay {
            if nav.searching {
                SearchScreen()
                    .transition(.move(edge: .trailing))
            }
        }
        .background(Theme.bgPrimary)
        .sheet(item: Binding(get: { nav.person.map(PersonID.init) }, set: { nav.person = $0?.id })) { person in
            ProfileSheet(userId: person.id)
        }
        .sheet(item: Binding(get: { nav.room.map(PersonID.init) }, set: { nav.room = $0?.id })) { room in
            RoomSheet(roomId: room.id)
        }
        // A person's and a channel's actions (You, Admin), over everything.
        .youActions()
        // The call's streams, music and sounds (Screens/Room).
        .roomOverlays(session.call.media)
        // The DM keys' dialogs: a changed password, a key change, putting the keys back.
        .modifier(DMKeyDialogs())
        // Outside the sheets, so what they hold has it too.
        .environment(nav)
        // Join, from Home, a room's sheet or the people: into the call, the sheet closing for it.
        .onChange(of: nav.joining) { _, room in
            guard let room else { return }
            nav.joining = nil
            nav.room = nil
            session.call.join(room)
        }
        .onChange(of: chat.channels.count, initial: true) { placeOnce() }
        // A tapped notification opens its channel, over whatever was open.
        .onChange(of: PushCenter.shared.requested, initial: true) { _, requested in
            guard let requested else { return }
            PushCenter.shared.requested = nil
            nav.person = nil
            nav.room = nil
            // A DM's notification opens its conversation.
            if session.dms.conversation(requested) != nil || PushCenter.shared.dmIds.contains(requested) {
                nav.showDM(requested)
            } else {
                nav.open(requested)
            }
        }
    }

    /// The tab's page above the bar.
    private var root: some View {
        VStack(spacing: 0) {
            Group {
                switch nav.tab {
                case .home: HomeScreen()
                case .channels: ChannelsScreen()
                case .messages: MessagesScreen(presentation: .root)
                case .you: YouTab()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            // The call you're in, above the bar.
            CallBar(call: session.call, edge: .bottom)
            TabBar(nav: nav)
                .ignoresSafeArea(.keyboard)
        }
        .background(Theme.bgPrimary)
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
        }
    }

    // MARK: Where it opens

    /// Once the channels are in. The app opens on Home; debug builds can open elsewhere.
    private func placeOnce() {
        guard !placed, chat.state == .loaded, !chat.channels.isEmpty else { return }
        placed = true
        #if DEBUG
        debugOpen()
        #endif
    }

    #if DEBUG
    /// For looking at screens: `-FluxOpen <channel or thread>`, `-FluxTab channels|messages|you`
    /// (`-FluxFind <words>` in the Channels tab's field), `-FluxMentions YES`, `-FluxSearch
    /// <text>`, `-FluxPerson <name>` (their card), `-FluxRoom <name>` (a room's sheet); in a
    /// channel, `-FluxMenu YES` (the channel menu) and `-FluxPeople YES` (the people sheet).
    private func debugOpen() {
        let defaults = UserDefaults.standard
        if let name = defaults.string(forKey: "FluxOpen") {
            if let channel = chat.channels.first(where: { $0.name == name }) {
                nav.open(channel.id)
            } else if let thread = chat.threads.values.first(where: { $0.name == name }) {
                if let parent = chat.channel(thread.parentChannelId) { nav.open(parent.id) }
                nav.push(thread.id)
            }
        }
        switch defaults.string(forKey: "FluxTab") {
        case "channels": nav.tab = .channels
        case "messages": nav.tab = .messages
        case "you": nav.tab = .you
        default: break
        }
        if defaults.bool(forKey: "FluxMentions") { nav.showMentions() }
        if defaults.string(forKey: "FluxSearch") != nil { nav.searching = true }
        if let name = defaults.string(forKey: "FluxPerson") {
            nav.person = chat.members.values.first { $0.username == name }?.userId
        }
        if let name = defaults.string(forKey: "FluxRoom") {
            nav.room = chat.rooms.first { $0.name == name }?.id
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
