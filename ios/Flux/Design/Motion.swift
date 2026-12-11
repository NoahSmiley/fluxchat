import SwiftUI
import UIKit

/// The phone's motion, the desktop's own numbers (src/lib/motion.ts, docs/MOTION.md). Nothing
/// that comes or goes only fades: it slides in from where it comes from and out the way it
/// leaves, its opacity riding along on the same curve. Menus and cards move 6 points away from
/// what they hang from and grow from 0.97 there; messages, faces and trays rise 12, new rows drop
/// 12 into place and leaving ones slide back up as the rest close over them; a tab's content or a
/// channel's chat slides 32 from the side it lies on; dialogs rise 14 from 0.98; badges, chips and
/// faces pop from 0.6 past 1.05; icons that swap turn a quarter. Under Reduce Motion nothing
/// travels or scales: what comes and goes crossfades in a frame (16 ms).
@MainActor
enum Motion {
    static var reduced: Bool { UIAccessibility.isReduceMotionEnabled }

    // MARK: Timing

    /// Arriving, `ms` long, on the desktop's EASE_ENTER: quick off the mark, settling without a
    /// long tail.
    static func arriving(_ ms: Double) -> Animation {
        reduced ? still : .timingCurve(0.2, 0.8, 0.2, 1, duration: ms / 1000)
    }

    /// Leaving after an arrival of `ms`: 0.7 of it, on EASE_EXIT, starting gently and speeding away.
    static func leaving(_ ms: Double) -> Animation {
        reduced ? still : .timingCurve(0.4, 0, 1, 1, duration: ms * 0.7 / 1000)
    }

    /// Dialogs, toasts, rows, messages, trays, tab content: 200 ms (DURATION.enter).
    static var enter: Animation { arriving(200) }
    /// Menus, popovers, toggles, badges, icon swaps, counts: 150 ms (DURATION.small).
    static var enterSmall: Animation { arriving(150) }
    /// Big pieces from their edge: 260 ms (DURATION.panel).
    static var enterPanel: Animation { arriving(260) }
    /// Leaving: 140, 105 and 182 ms.
    static var exit: Animation { leaving(200) }
    static var exitSmall: Animation { leaving(150) }
    static var exitPanel: Animation { leaving(260) }
    /// A large move: neighbours making room or closing a gap, a face crossing to its new slot
    /// (DURATION.move, 240 ms).
    static var move: Animation { arriving(240) }
    /// A screen pushed over another (search, archived threads), as a panel from its edge.
    static var push: Animation { arriving(260) }
    /// A pop: from 0.6 up past 1.05 and settling at 1 (SCALE.pop, SCALE.popPeak), about as quick as
    /// the desktop's 150 ms keyframes; the one overshoot the language has.
    static var pop: Animation { reduced ? still : .spring(response: 0.2, dampingFraction: 0.55) }
    /// Reduce Motion's one frame (REDUCED_MS).
    static let still = Animation.linear(duration: 0.016)

    // MARK: Distances, in points (TRAVEL, the desktop's pixels)

    enum Travel {
        /// Menus, popovers and cards, away from what they hang from (TRAVEL.anchor).
        static let menu: CGFloat = 6
        /// A new message or face rising, a row dropping into place, a tray rising (TRAVEL.list).
        static let message: CGFloat = 12
        static let row: CGFloat = 12
        static let tray: CGFloat = 12
        /// A dialog rising (TRAVEL.dialog).
        static let modal: CGFloat = 14
        /// A tab's content, a channel's chat, a deleted message (TRAVEL.tab).
        static let pane: CGFloat = 32
        /// The pill over the chat comes from under the chat's top edge: its height and its gap,
        /// as the desktop's toasts travel their width and 16.
        static let toast: CGFloat = 44
        /// A line of text taking another's place (typing, Securing), as an anchored thing moves.
        static let line: CGFloat = 6
    }

    /// SCALE.anchor, SCALE.sheet and SCALE.pop.
    static let menuScale: CGFloat = 0.97
    static let modalScale: CGFloat = 0.98
    static let popScale: CGFloat = 0.6
    /// ICON_TURN.
    static let turn: Double = 90

    /// A distance, or none under Reduce Motion.
    static func travel(_ distance: CGFloat) -> CGFloat { reduced ? 0 : distance }
}

// MARK: - The transition

/// Content arriving from an offset (and a scale or a turn about an anchor) and leaving to one, its
/// opacity riding along on the same curve, as the desktop's ui-in and ui-out keyframes move
/// transform and opacity together. It moves on its own animations, not the change's: some changes
/// come with SwiftUI's animations switched off (a list's row applied without UIKit's), and a
/// transition's attached animation then doesn't run, while these do. Under Reduce Motion the
/// offsets, scales and turns are taken out where it's made (AnyTransition's factories below),
/// leaving a frame's crossfade.
struct MotionSlide: Transition {
    var x: CGFloat = 0
    var y: CGFloat = 0
    var scale: CGFloat = 1
    var anchor: UnitPoint = .center
    var rotation: Double = 0
    var enter: Animation = Motion.enter
    var exit: Animation = Motion.exit

    func body(content: Content, phase: TransitionPhase) -> some View {
        let shown = phase.isIdentity
        content
            .animation(phase == .didDisappear ? exit : enter) {
                $0.rotationEffect(.degrees(shown ? 0 : rotation))
                    .scaleEffect(shown ? 1 : scale, anchor: anchor)
                    .offset(x: shown ? 0 : x, y: shown ? 0 : y)
                    .opacity(shown ? 1 : 0)
            }
            // What is leaving stays where it was until it has gone, out of reach: no touch lands on
            // it and VoiceOver doesn't find it.
            .allowsHitTesting(phase != .didDisappear)
            .accessibilityHidden(phase == .didDisappear)
    }

    /// Itself on these animations, attached too (so the view stays until its exit has run).
    func moving(_ enter: Animation, _ exit: Animation) -> AnyTransition {
        var arriving = self
        arriving.enter = enter
        arriving.exit = exit
        return .asymmetric(insertion: AnyTransition(arriving).animation(enter), removal: AnyTransition(arriving).animation(exit))
    }
}

/// What a channel swap or a tab change slides in from, read as the transition runs (the leaving
/// view's transition was made before the change that removes it, so it can't carry the side).
@MainActor
enum PaneSide {
    /// Where the arriving pane comes from: below (+1) or above (-1), right (+1) or left (-1).
    static var channel: CGFloat = 1
    static var tab: CGFloat = 1
}

/// A pane arriving 32 points from its side and the one it replaces leaving toward the other.
struct PaneSlide: Transition {
    enum Axis { case channel, tab }
    let axis: Axis
    let enter: Animation
    let exit: Animation

    func body(content: Content, phase: TransitionPhase) -> some View {
        let side = axis == .channel ? PaneSide.channel : PaneSide.tab
        let leaving = phase == .didDisappear
        // Arriving from `side`, leaving toward the other one.
        let distance = Motion.travel(Motion.Travel.pane) * (phase == .willAppear ? side : leaving ? -side : 0)
        content
            .animation(leaving ? exit : enter) {
                $0.offset(x: axis == .tab ? distance : 0, y: axis == .channel ? distance : 0)
                    .opacity(phase.isIdentity ? 1 : 0)
            }
            // The pane sliding out is out of reach while it goes.
            .allowsHitTesting(!leaving)
            .accessibilityHidden(leaving)
    }
}

extension AnyTransition {
    /// In from `edge`'s side by `distance`, and out that way: trays, lines, rows.
    @MainActor static func slide(_ edge: Edge, by distance: CGFloat = Motion.Travel.tray,
                                 enter: Animation = Motion.enter, exit: Animation = Motion.exit) -> AnyTransition {
        let d = Motion.travel(distance)
        let move = switch edge {
        case .top: MotionSlide(y: -d)
        case .bottom: MotionSlide(y: d)
        case .leading: MotionSlide(x: -d)
        case .trailing: MotionSlide(x: d)
        }
        return move.moving(enter, exit)
    }

    /// All the way in from `edge` and back out to it: bars that live on an edge, and the call's
    /// panel. (By the view's own size, so on the change's animation.)
    @MainActor static func edge(_ edge: Edge, enter: Animation = Motion.enter, exit: Animation = Motion.exit) -> AnyTransition {
        guard !Motion.reduced else { return MotionSlide().moving(Motion.still, Motion.still) }
        return .asymmetric(insertion: AnyTransition.move(edge: edge).combined(with: .opacity).animation(enter),
                           removal: AnyTransition.move(edge: edge).combined(with: .opacity).animation(exit))
    }

    /// A menu, popover or card: 6 points away from its anchor and up from 0.97 there, on the
    /// small timing.
    @MainActor static func menu(_ anchor: UnitPoint, enter: Animation = Motion.enterSmall, exit: Animation = Motion.exitSmall) -> AnyTransition {
        let d = Motion.travel(Motion.Travel.menu)
        // Hanging from its top it comes down from it; from its bottom, up from it.
        return MotionSlide(y: anchor.y < 0.5 ? -d : anchor.y > 0.5 ? d : 0,
                           scale: Motion.reduced ? 1 : Motion.menuScale, anchor: anchor).moving(enter, exit)
    }

    /// A row in a list: down 12 into place, and back up out of it as the rest close over it.
    @MainActor static var row: AnyTransition { slide(.top, by: Motion.Travel.row) }

    /// A face in a row of them (a room's, a call's): rising 12 into its slot as it pops from 0.6,
    /// and sinking back out of it as its neighbours slide over.
    @MainActor static var face: AnyTransition {
        MotionSlide(y: Motion.travel(Motion.Travel.message), scale: Motion.reduced ? 1 : Motion.popScale).moving(Motion.pop, Motion.exitSmall)
    }

    /// A badge, a chip or a dot: popping in from 0.6, just past its size and back; shrinking away.
    @MainActor static var pop: AnyTransition { popping(from: .center) }

    /// The pop, about `anchor` (a row of reaction chips pops from its first one).
    @MainActor static func popping(from anchor: UnitPoint) -> AnyTransition {
        MotionSlide(scale: Motion.reduced ? 1 : Motion.popScale, anchor: anchor).moving(Motion.pop, Motion.exitSmall)
    }

    /// A ring or a mark on something already there: growing onto it from 0.6, shrinking off it,
    /// without the badge's overshoot.
    @MainActor static var grow: AnyTransition {
        MotionSlide(scale: Motion.reduced ? 1 : Motion.popScale).moving(Motion.enterSmall, Motion.exitSmall)
    }

    /// A stateful icon swapping for another (mute, deafen, play): the new one turns in a quarter
    /// turn, the old one turns on out.
    @MainActor static var turn: AnyTransition {
        let r = Motion.reduced
        return .asymmetric(
            insertion: MotionSlide(scale: r ? 1 : Motion.popScale, rotation: r ? 0 : -Motion.turn).moving(Motion.enterSmall, Motion.exitSmall),
            removal: MotionSlide(scale: r ? 1 : Motion.popScale, rotation: r ? 0 : Motion.turn).moving(Motion.enterSmall, Motion.exitSmall))
    }

    /// A dialog: rising 14 from 0.98.
    @MainActor static var modal: AnyTransition {
        MotionSlide(y: Motion.travel(Motion.Travel.modal), scale: Motion.reduced ? 1 : Motion.modalScale).moving(Motion.enter, Motion.exit)
    }

    /// A channel's chat swapping in: from below for one further down the list, from above for one
    /// further up. The one it replaces goes at once, as the desktop's does: nothing copies a whole
    /// chat to slide it away.
    @MainActor static var channelSwap: AnyTransition {
        .asymmetric(insertion: AnyTransition(PaneSlide(axis: .channel, enter: Motion.enter, exit: Motion.exit)).animation(Motion.enter),
                    removal: .identity)
    }

    /// A tab's content: in from the tab's side, the last one out the other way.
    @MainActor static var tabSwap: AnyTransition {
        let slide = PaneSlide(axis: .tab, enter: Motion.enter, exit: Motion.exit)
        return .asymmetric(insertion: AnyTransition(slide).animation(Motion.enter), removal: AnyTransition(slide).animation(Motion.exit))
    }
}
// MARK: - Counts and icons

extension View {
    /// A number that rolls to its next value, up as it rises and down as it falls.
    func rolling(_ value: Int) -> some View {
        contentTransition(.numericText(value: Double(value)))
            .animation(Motion.enterSmall, value: value)
    }
}

/// An icon that turns into the next one when it changes (mute, deafen, play and pause).
struct TurningIcon: View {
    let icon: Icon
    var size: CGFloat = 16

    var body: some View {
        ZStack {
            IconView(icon: icon, size: size)
                .id(icon)
                .transition(.turn)
        }
        .frame(width: size, height: size)
    }
}
