import FluxChat
import FluxProtocol
import SwiftUI
import UIKit

/// The signed-in app, laid out as Discord's phone app is: the conversation in the middle, which a
/// swipe right (or the header's menu) slides aside for the drawer of channels, and a swipe left for
/// the members. Under the drawer, the bar of Home, Mentions and You. The columns are the desktop's
/// sidebar, chat view and rail, in its colors: graphite steps and hairlines, no shadows.
struct HomeShell: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var nav = Navigator()
    /// A swipe's travel so far, added to where the columns rest.
    @State private var drag: CGFloat = 0
    /// The column under the conversation: the drawer or the members, whichever was last shown.
    @State private var beneath = Navigator.Panel.drawer
    /// Whether the column beneath shows at all. While the conversation covers it, it isn't drawn,
    /// so nothing of it is read out or found under the conversation.
    @State private var uncovered = false
    @State private var placed = false

    /// How much of the conversation shows beside an open drawer or members column: enough to
    /// see it is there, and to tap back to it.
    static let peek: CGFloat = 56

    var body: some View {
        GeometryReader { geometry in
            let side = max(260, geometry.size.width - Self.peek)
            let offset = offset(side)
            ZStack(alignment: .bottom) {
                columns(width: geometry.size.width, side: side, offset: offset)
                    .gesture(SwipeBetweenColumns(
                        allows: { velocity in allows(velocity) },
                        changed: { translation in
                            drag = translation
                            let moved = self.offset(side)
                            if moved != 0 {
                                beneath = moved > 0 ? .drawer : .members
                                uncovered = true
                            }
                        },
                        ended: { translation, velocity in settle(side: side, translation: translation, velocity: velocity) }
                    ))
                if nav.tab != .home {
                    tabScreen
                        .transition(.opacity)
                }
                TabBar(nav: nav)
                    .offset(y: tabBarDrop(side: side, offset: offset))
                    .ignoresSafeArea(.keyboard)
                if nav.searching {
                    SearchScreen()
                        .transition(.move(edge: .trailing))
                        .zIndex(2)
                }
            }
        }
        .background(Theme.bgSecondary)
        .environment(nav)
        .sheet(item: Binding(get: { nav.person.map(PersonID.init) }, set: { nav.person = $0?.id })) { person in
            PersonCard(userId: person.id)
        }
        .onChange(of: chat.channels.count, initial: true) { placeOnce() }
        .onChange(of: nav.panel, initial: true) { _, panel in
            if panel != .chat {
                beneath = panel
                uncovered = true
            }
        }
        // Covered again once the conversation has slid back over it.
        .task(id: nav.panel) {
            guard nav.panel == .chat else { return }
            try? await Task.sleep(for: .milliseconds(500))
            if nav.panel == .chat, drag == 0 { uncovered = false }
        }
        // A tapped notification opens its channel, over whatever was open.
        .onChange(of: PushCenter.shared.requested, initial: true) { _, requested in
            guard let requested else { return }
            PushCenter.shared.requested = nil
            nav.person = nil
            nav.open(requested)
        }
    }

    // MARK: The columns

    private func columns(width: CGFloat, side: CGFloat, offset: CGFloat) -> some View {
        ZStack(alignment: .topLeading) {
            if uncovered, beneath == .drawer {
                Drawer()
                    .frame(width: side)
            }
            if uncovered, beneath == .members {
                MembersPanel()
                    .frame(width: side)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
            center
                .accessibilityHidden(nav.panel != .chat)
                .frame(width: width)
                .background(Theme.bgPrimary)
                // The edge it slid from, where it meets the column beside it.
                .overlay(alignment: beneath == .drawer ? .leading : .trailing) {
                    if offset != 0 { Theme.border.frame(width: 1).ignoresSafeArea() }
                }
                .overlay {
                    if nav.panel != .chat {
                        // Beside an open column, the conversation is one tap back to.
                        Color.clear
                            .contentShape(Rectangle())
                            .onTapGesture { nav.show(.chat) }
                            .accessibilityElement()
                            .accessibilityLabel("Back to the conversation")
                            .accessibilityAddTraits(.isButton)
                    }
                }
                .offset(x: offset)
        }
        .frame(width: width, alignment: .leading)
    }

    @ViewBuilder
    private var center: some View {
        switch nav.place {
        case .channel(let id)?:
            ChatScreen(channelId: id).id(id)
        case .newThread(let message)?:
            NewThreadScreen(starter: message).id("new-\(message.id)")
        case nil:
            VStack(spacing: 0) {
                ChatHeader(title: chat.community?.name ?? "")
                Group {
                    switch chat.state {
                    case .loading:
                        DelayedSpinner()
                    case .failed(let message):
                        VStack(spacing: 12) {
                            Text(message).type(.md).foregroundStyle(Theme.textSecondary)
                            Button("Retry") { Task { await chat.load() } }
                                .buttonStyle(FluxButtonStyle(variant: .secondary, height: 32, fullWidth: false))
                        }
                    case .loaded:
                        Text("No channels yet.").type(.md).foregroundStyle(Theme.textMuted)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    @ViewBuilder
    private var tabScreen: some View {
        switch nav.tab {
        case .mentions: MentionsScreen()
        case .you: YouScreen()
        case .home: EmptyView()
        }
    }

    // MARK: Swiping

    /// Where the conversation rests for the column in front, plus the swipe, kept between the
    /// columns that swipe can reach.
    private func offset(_ side: CGFloat) -> CGFloat {
        switch nav.panel {
        case .drawer: min(side, max(0, side + drag))
        case .chat: min(side, max(-side, drag))
        case .members: min(0, max(-side, -side + drag))
        }
    }

    /// A sideways swipe moves the columns only toward one that is there to show.
    private func allows(_ velocity: CGFloat) -> Bool {
        guard nav.tab == .home, !nav.searching else { return false }
        switch nav.panel {
        case .drawer: return velocity < 0
        case .members: return velocity > 0
        case .chat: return true
        }
    }

    /// Where a swipe lands: a flick goes the way it was flicked, a slow drag to the nearer column.
    private func settle(side: CGFloat, translation: CGFloat, velocity: CGFloat) {
        let resting: CGFloat = switch nav.panel {
        case .drawer: side
        case .chat: 0
        case .members: -side
        }
        let at = resting + translation
        let fast = abs(velocity) > 500
        var target = nav.panel
        switch nav.panel {
        case .drawer:
            if (fast && velocity < 0) || at < side / 2 { target = .chat }
        case .members:
            if (fast && velocity > 0) || at > -side / 2 { target = .chat }
        case .chat:
            if fast {
                target = velocity > 0 && at > 0 ? .drawer : velocity < 0 && at < 0 ? .members : .chat
            } else if at > side / 2 {
                target = .drawer
            } else if at < -side / 2 {
                target = .members
            }
        }
        if target != .chat { UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil) }
        withAnimation(reduceMotion ? .easeOut(duration: 0.09) : Navigator.slide) {
            nav.panel = target
            drag = 0
        }
        if target == .chat {
            // A swipe that came back to the conversation covers the column again.
            Task {
                try? await Task.sleep(for: .milliseconds(500))
                if nav.panel == .chat, drag == 0 { uncovered = false }
            }
        }
    }

    /// The bar rises with the drawer and leaves with it; on Mentions and You it stays.
    private func tabBarDrop(side: CGFloat, offset: CGFloat) -> CGFloat {
        guard nav.tab == .home, !nav.searching else { return nav.searching ? 200 : 0 }
        let shown = max(0, min(1, offset / side))
        return (1 - shown) * 140
    }

    // MARK: Where it opens

    /// Once the channels are in: the channel or thread opened last, else the first channel, with
    /// the drawer in front the first time so the channels are there to pick from.
    private func placeOnce() {
        guard !placed, chat.state == .loaded, !chat.channels.isEmpty else { return }
        placed = true
        if nav.place != nil { return }
        let rows = chat.channelRows.filter { $0.channel.type == .text }
        if let last = UserDefaults.standard.string(forKey: Navigator.lastPlaceKey),
           chat.channel(last) != nil || chat.thread(last) != nil {
            nav.place = .channel(last)
            nav.panel = .chat
        } else if let first = rows.first {
            nav.place = .channel(first.channel.id)
            nav.panel = .drawer
        }
        #if DEBUG
        debugOpen()
        #endif
    }

    #if DEBUG
    /// For looking at screens: `-FluxOpen <channel or thread>`, `-FluxPanel drawer|members`,
    /// `-FluxTab mentions|you`, `-FluxSearch <text>`, `-FluxPerson <name>` (their card).
    private func debugOpen() {
        let defaults = UserDefaults.standard
        if let name = defaults.string(forKey: "FluxOpen") {
            if let channel = chat.channels.first(where: { $0.name == name }) {
                nav.place = .channel(channel.id)
                nav.panel = .chat
            } else if let thread = chat.threads.values.first(where: { $0.name == name }) {
                nav.place = .channel(thread.id)
                nav.panel = .chat
            }
        }
        switch defaults.string(forKey: "FluxPanel") {
        case "drawer": nav.panel = .drawer
        case "members": nav.panel = .members
        case "chat": nav.panel = .chat
        default: break
        }
        switch defaults.string(forKey: "FluxTab") {
        case "mentions": nav.tab = .mentions
        case "you": nav.tab = .you
        default: break
        }
        if defaults.string(forKey: "FluxSearch") != nil { nav.searching = true }
        if let name = defaults.string(forKey: "FluxPerson") {
            nav.person = chat.members.values.first { $0.username == name }?.userId
        }
    }
    #endif
}

private struct PersonID: Identifiable {
    let id: String
}

/// A sideways pan over the columns. Vertical lists wait to see whether a swipe is one (it fails at
/// once when it isn't), so a column never scrolls while it slides; a list that scrolls sideways
/// (code, a gallery) keeps its own swipes.
struct SwipeBetweenColumns: UIGestureRecognizerRepresentable {
    /// Whether a swipe with this horizontal velocity may start.
    var allows: (CGFloat) -> Bool
    var changed: (CGFloat) -> Void
    var ended: (_ translation: CGFloat, _ velocity: CGFloat) -> Void

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.maximumNumberOfTouches = 1
        pan.delegate = context.coordinator
        return pan
    }

    func updateUIGestureRecognizer(_ recognizer: UIPanGestureRecognizer, context: Context) {
        context.coordinator.allows = allows
    }

    func handleUIGestureRecognizerAction(_ recognizer: UIPanGestureRecognizer, context: Context) {
        let translation = recognizer.translation(in: recognizer.view).x
        switch recognizer.state {
        case .began:
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            changed(translation)
        case .changed:
            changed(translation)
        case .ended:
            ended(translation, recognizer.velocity(in: recognizer.view).x)
        case .cancelled, .failed:
            ended(0, 0)
        default:
            break
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var allows: (CGFloat) -> Bool = { _ in true }

        func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
            guard let pan = gesture as? UIPanGestureRecognizer else { return false }
            let velocity = pan.velocity(in: pan.view)
            return abs(velocity.x) > abs(velocity.y) * 1.2 && allows(velocity.x)
        }

        func gestureRecognizer(_ gesture: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            guard let scroll = other.view as? UIScrollView, other === scroll.panGestureRecognizer else { return false }
            return scroll.contentSize.width <= scroll.bounds.width + 1
        }
    }
}
