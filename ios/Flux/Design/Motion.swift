import SwiftUI
import UIKit

/// The phone's motion, the desktop's in springs (docs/MOTION.md). Nothing that comes or goes
/// only fades: it slides in from where it comes from and out the way it leaves, its opacity riding
/// along only at the ends (up in the first few points, down in the last). Menus and cards move a
/// few points away from what they hang from and grow from 0.97 there; new rows slide down into
/// place and leaving ones slide back up as the rest close over them; a channel or a tab's content
/// slides toward the side it lies on; toasts and trays slide in from their edge; badges pop. Under
/// Reduce Motion nothing travels: what comes and goes crossfades in a frame.
@MainActor
enum Motion {
    static var reduced: Bool { UIAccessibility.isReduceMotionEnabled }

    // MARK: Timing (the desktop's: enter 200 ms, small 150, big panels 260, exits at 0.7)

    /// Arriving: the desktop's 200 ms on its arriving curve, as a spring that doesn't overshoot.
    static var enter: Animation { reduced ? still : .spring(response: 0.32, dampingFraction: 0.86) }
    /// Small things arriving (an icon, a chip, a line): 150 ms.
    static var enterSmall: Animation { reduced ? still : .spring(response: 0.24, dampingFraction: 0.86) }
    /// Big pieces arriving (the channel menu, a channel's chat): 260 ms.
    static var enterPanel: Animation { reduced ? still : .spring(response: 0.38, dampingFraction: 0.88) }
    /// Leaving, about 0.7 of arriving and with no tail.
    static var exit: Animation { reduced ? still : .spring(response: 0.22, dampingFraction: 1) }
    static var exitSmall: Animation { reduced ? still : .spring(response: 0.17, dampingFraction: 1) }
    static var exitPanel: Animation { reduced ? still : .spring(response: 0.27, dampingFraction: 1) }
    /// Moving in place: neighbours making room or closing a gap, a face to its new slot.
    static var move: Animation { reduced ? still : .spring(response: 0.32, dampingFraction: 0.9) }
    /// A screen's slide over another (search), as a push moves: quick, settling without a bounce.
    static var push: Animation { reduced ? still : .spring(response: 0.34, dampingFraction: 1) }
    /// A badge's pop: from 0.6 just past 1 (about 1.05) and back.
    static var pop: Animation { reduced ? still : .spring(response: 0.3, dampingFraction: 0.55) }
    /// Reduce Motion's one frame.
    static let still = Animation.linear(duration: 1.0 / 60)

    /// The opacity riding a slide: up in the first few points of an arrival, down in the last few
    /// of a departure (the desktop's exits are about 140 ms).
    static var fadeIn: Animation { reduced ? still : .linear(duration: 0.07) }
    static var fadeOut: Animation { reduced ? still : .linear(duration: 0.07).delay(0.08) }

    // MARK: Distances, in points (the desktop's, in pixels)

    enum Travel {
        /// Menus, popovers and cards, away from what they hang from.
        static let menu: CGFloat = 6
        /// A new message, up from the bottom.
        static let message: CGFloat = 10
        /// A new row in a list, down into place; a leaving one, back up.
        static let row: CGFloat = 8
        /// A tray, a line or a chip, from its edge.
        static let tray: CGFloat = 8
        /// A dialog, rising.
        static let modal: CGFloat = 14
        /// A channel's chat or a tab's content, toward the side it lies on.
        static let pane: CGFloat = 24
    }

    static let menuScale: CGFloat = 0.97
    static let modalScale: CGFloat = 0.98
    static let popScale: CGFloat = 0.6
    /// Someone joining a row of faces scales in at their slot from this.
    static let faceScale: CGFloat = 0.8

    /// A distance, or none under Reduce Motion.
    static func travel(_ distance: CGFloat) -> CGFloat { reduced ? 0 : distance }
}

// MARK: - The transition

/// Content arriving from an offset (and a scale or a turn about an anchor) and leaving to one, its
/// opacity riding along only at the ends. It moves on its own animations, not the change's: some
/// changes come with SwiftUI's animations switched off (a sheet closing, a list's row applied
/// without UIKit's), and a transition's attached animation then doesn't run, while these do. Under
/// Reduce Motion the offsets and scales are taken out where it's made (AnyTransition's factories
/// below), leaving a frame's crossfade.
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
        let leaving = phase == .didDisappear
        content
            .animation(leaving ? exit : enter) {
                $0.rotationEffect(.degrees(shown ? 0 : rotation))
                    .scaleEffect(shown ? 1 : scale, anchor: anchor)
                    .offset(x: shown ? 0 : x, y: shown ? 0 : y)
            }
            // Arriving, it's there after a few points; leaving, until the last few.
            .animation(leaving ? Motion.fadeOut : Motion.fadeIn) { $0.opacity(shown ? 1 : 0) }
    }

    /// Itself on these animations, attached too (so the view stays until its exit has run).
    func moving(_ enter: Animation, _ exit: Animation) -> AnyTransition {
        var arriving = self
        arriving.enter = enter
        arriving.exit = exit
        return .asymmetric(insertion: AnyTransition(arriving).animation(enter), removal: AnyTransition(arriving).animation(exit))
    }
}

/// What a channel swap or a tab change slides toward, read as the transition runs (the leaving
/// view's transition was made before the change that removes it, so it can't carry the side).
@MainActor
enum PaneSide {
    /// Where the arriving pane comes from: below (+1) or above (-1), right (+1) or left (-1).
    static var channel: CGFloat = 1
    static var tab: CGFloat = 1
}

/// A pane arriving from its side and the one it replaces leaving toward the other.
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
            .animation(leaving ? exit : enter) { $0.offset(x: axis == .tab ? distance : 0, y: axis == .channel ? distance : 0) }
            .animation(leaving ? Motion.fadeOut : Motion.fadeIn) { $0.opacity(phase.isIdentity ? 1 : 0) }
    }

    func moving() -> AnyTransition {
        .asymmetric(insertion: AnyTransition(self).animation(enter), removal: AnyTransition(self).animation(exit))
    }
}

extension AnyTransition {
    /// In from `edge`'s side by `distance`, and out that way: trays, toasts, lines.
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
        let fade = MotionSlide().moving(enter, exit)
        guard !Motion.reduced else { return MotionSlide().moving(Motion.still, Motion.still) }
        return .asymmetric(insertion: AnyTransition.move(edge: edge).animation(enter).combined(with: fade),
                           removal: AnyTransition.move(edge: edge).animation(exit).combined(with: fade))
    }

    /// A menu, popover or card: a few points away from its anchor and up from 0.97 there.
    @MainActor static func menu(_ anchor: UnitPoint, enter: Animation = Motion.enter, exit: Animation = Motion.exit) -> AnyTransition {
        let d = Motion.travel(Motion.Travel.menu)
        // Hanging from its top it comes down from it; from its bottom, up from it.
        return MotionSlide(y: anchor.y < 0.5 ? -d : anchor.y > 0.5 ? d : 0,
                           scale: Motion.reduced ? 1 : Motion.menuScale, anchor: anchor).moving(enter, exit)
    }

    /// A row in a list: down into place, and back up out of it as the rest close over it.
    @MainActor static var row: AnyTransition { slide(.top, by: Motion.Travel.row) }

    /// A face in a row of them (a room's, a call's): up into its slot, growing, and back down out
    /// of it as its neighbours slide over.
    @MainActor static var face: AnyTransition {
        MotionSlide(y: Motion.travel(Motion.Travel.row), scale: Motion.reduced ? 1 : Motion.faceScale).moving(Motion.enter, Motion.exit)
    }

    /// A badge or a dot: popping in from 0.6, just past its size and back; shrinking away.
    @MainActor static var pop: AnyTransition { popping(from: .center) }

    /// The pop, about `anchor` (a row of reaction chips pops from its first one).
    @MainActor static func popping(from anchor: UnitPoint) -> AnyTransition {
        MotionSlide(scale: Motion.reduced ? 1 : Motion.popScale, anchor: anchor).moving(Motion.pop, Motion.exitSmall)
    }

    /// A ring or a mark on something already there: growing onto it, shrinking off it.
    @MainActor static var grow: AnyTransition {
        MotionSlide(scale: Motion.reduced ? 1 : Motion.faceScale).moving(Motion.enterSmall, Motion.exitSmall)
    }

    /// A stateful icon swapping for another (mute, deafen, play): the new one turns in a quarter
    /// turn, the old one turns on out.
    @MainActor static var turn: AnyTransition {
        let r = Motion.reduced
        return .asymmetric(
            insertion: MotionSlide(scale: r ? 1 : 0.6, rotation: r ? 0 : -90).moving(Motion.enterSmall, Motion.exitSmall),
            removal: MotionSlide(scale: r ? 1 : 0.6, rotation: r ? 0 : 90).moving(Motion.enterSmall, Motion.exitSmall))
    }

    /// A dialog: rising 14 from 0.98.
    @MainActor static var modal: AnyTransition {
        MotionSlide(y: Motion.travel(Motion.Travel.modal), scale: Motion.reduced ? 1 : Motion.modalScale).moving(Motion.enter, Motion.exit)
    }

    /// A channel's chat swapping in (from below for one further down the list, from above for
    /// one further up) while the one it replaces slides the other way.
    @MainActor static var channelSwap: AnyTransition {
        PaneSlide(axis: .channel, enter: Motion.enterPanel, exit: Motion.exitPanel).moving()
    }

    /// A tab's content: in from the tab's side, the last one out the other way.
    @MainActor static var tabSwap: AnyTransition {
        PaneSlide(axis: .tab, enter: Motion.enter, exit: Motion.exit).moving()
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
