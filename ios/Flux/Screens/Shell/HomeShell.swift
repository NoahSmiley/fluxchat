import FluxChat
import FluxProtocol
import SwiftUI
import UIKit

/// The signed-in app: two screens, each the phone's whole width, side by side as the desktop sets
/// its chat beside its sidebar and its rail. The conversation is first; the channels, with the
/// rail of people along the very right edge and the bar of Home, Mentions and You under them,
/// slide in over it from the right (a swipe left, or the header's channels button) and back out
/// (a swipe right, or a channel). Both are the desktop's surfaces: graphite steps and hairlines,
/// no shadows.
struct HomeShell: View {
    @Environment(ChatStore.self) private var chat
    @Environment(Session.self) private var session
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var nav = Navigator()
    /// A swipe's travel so far, added to where the channels rest.
    @State private var drag: CGFloat = 0
    /// Whether the channels show at all. While the conversation is in front they aren't drawn, so
    /// nothing of them is read out or found beside it.
    @State private var uncovered = false
    @State private var placed = false

    var body: some View {
        GeometryReader { geometry in
            let width = geometry.size.width
            let left = channelsLeft(width)
            // How far in the channels are: 0 with the conversation in front, 1 with them.
            let progress = 1 - left / width
            ZStack(alignment: .topLeading) {
                center
                    .frame(width: width)
                    .background(Theme.bgPrimary)
                    .accessibilityHidden(nav.panel != .chat)
                    // A third of the way along, as a screen under a pushed one moves.
                    .offset(x: reduceMotion ? 0 : -width * 0.3 * progress)
                if uncovered || nav.panel == .channels {
                    channels
                        .frame(width: width)
                        // The edge it slides in by, where it meets the conversation.
                        .overlay(alignment: .leading) {
                            if left > 0 { Theme.border.frame(width: 1).ignoresSafeArea() }
                        }
                        .offset(x: left)
                }
            }
            .frame(width: width, alignment: .leading)
            .gesture(SwipeBetweenColumns(
                allows: { velocity in allows(velocity) },
                changed: { translation in
                    drag = translation
                    if translation != 0 { uncovered = true }
                },
                ended: { translation, velocity in settle(width: width, translation: translation, velocity: velocity) }
            ))
            .overlay {
                if nav.searching {
                    SearchScreen()
                        .transition(.move(edge: .trailing))
                }
            }
        }
        .background(Theme.bgPrimary)
        .environment(nav)
        .sheet(item: Binding(get: { nav.person.map(PersonID.init) }, set: { nav.person = $0?.id })) { person in
            PersonCard(userId: person.id)
        }
        .onChange(of: chat.channels.count, initial: true) { placeOnce() }
        .onChange(of: nav.panel, initial: true) { _, panel in
            if panel == .channels { uncovered = true }
        }
        // Not drawn again once the conversation has slid back over them.
        .task(id: nav.panel) { await coverAfterSlide() }
        // A tapped notification opens its channel, over whatever was open.
        .onChange(of: PushCenter.shared.requested, initial: true) { _, requested in
            guard let requested else { return }
            PushCenter.shared.requested = nil
            nav.person = nil
            nav.open(requested)
        }
    }

    // MARK: The screens

    /// The channels screen: the channels (or Mentions, or You) above the bar.
    private var channels: some View {
        ZStack(alignment: .bottom) {
            Group {
                switch nav.tab {
                case .home: ChannelsScreen()
                case .mentions: MentionsScreen()
                case .you: YouScreen()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            TabBar(nav: nav)
                .ignoresSafeArea(.keyboard)
        }
        .background(Theme.bgSecondary)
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

    // MARK: Swiping

    /// Where the channels' left edge is: the screen's width while the conversation is in front, 0
    /// with them in front, the swipe in between.
    private func channelsLeft(_ width: CGFloat) -> CGFloat {
        switch nav.panel {
        case .chat: min(width, max(0, width + drag))
        case .channels: min(width, max(0, drag))
        }
    }

    /// A swipe left brings the channels; a swipe right takes them back to the conversation.
    private func allows(_ velocity: CGFloat) -> Bool {
        guard !nav.searching else { return false }
        switch nav.panel {
        case .chat: return velocity < 0
        case .channels: return velocity > 0 && nav.place != nil
        }
    }

    /// Where a swipe lands: a flick goes the way it was flicked, a slow drag to the nearer screen.
    private func settle(width: CGFloat, translation: CGFloat, velocity: CGFloat) {
        let left = channelsLeft(width)
        let fast = abs(velocity) > 500
        var target = nav.panel
        switch nav.panel {
        case .chat:
            if (fast && velocity < 0) || left < width / 2 { target = .channels }
        case .channels:
            if (fast && velocity > 0) || left > width / 2 { target = .chat }
        }
        if target == .channels {
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            if nav.panel != .channels { nav.tab = .home }
        }
        withAnimation(reduceMotion ? .easeOut(duration: 0.09) : Navigator.slide) {
            nav.panel = target
            drag = 0
        }
        // A swipe that came back to where it was moves no panel: the cover is decided here too.
        if target == .chat { Task { await coverAfterSlide() } }
    }

    private func coverAfterSlide() async {
        guard nav.panel == .chat else { return }
        try? await Task.sleep(for: .milliseconds(500))
        if nav.panel == .chat, drag == 0 { uncovered = false }
    }

    // MARK: Where it opens

    /// Once the channels are in: the conversation, on the channel or thread opened last, else the
    /// first channel.
    private func placeOnce() {
        guard !placed, chat.state == .loaded, !chat.channels.isEmpty else { return }
        placed = true
        if nav.place != nil { return }
        let rows = chat.channelRows.filter { $0.channel.type == .text }
        if let last = UserDefaults.standard.string(forKey: Navigator.lastPlaceKey),
           chat.channel(last) != nil || chat.thread(last) != nil {
            nav.place = .channel(last)
        } else if let first = rows.first {
            nav.place = .channel(first.channel.id)
        }
        nav.panel = .chat
        #if DEBUG
        debugOpen()
        #endif
    }

    #if DEBUG
    /// For looking at screens: `-FluxOpen <channel or thread>`, `-FluxPanel channels|chat`,
    /// `-FluxTab mentions|you`, `-FluxSearch <text>`, `-FluxPerson <name>` (their card),
    /// `-FluxRail dms` (direct messages beside the rail); `-FluxChannels left|tidy|discord` sets
    /// the channels screen's arrangement (`ChannelsLayout`).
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
        case "channels": nav.panel = .channels
        case "chat": nav.panel = .chat
        default: break
        }
        switch defaults.string(forKey: "FluxTab") {
        case "mentions":
            nav.panel = .channels
            nav.tab = .mentions
        case "you":
            nav.panel = .channels
            nav.tab = .you
        default: break
        }
        if defaults.string(forKey: "FluxRail") == "dms" { nav.rail = .directMessages }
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

/// A sideways pan between the screens. Vertical lists wait to see whether a swipe is one (it fails
/// at once when it isn't), so a list never scrolls while it slides; a list that scrolls sideways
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
