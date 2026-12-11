import SwiftUI

/// The desktop's glide (src/lib/glide.ts): rooms, the people in them, "Create room" and the call's
/// panel come and go on one duration and curve, so the pieces move as one. Things that move slide
/// home in 300 ms, smooth at both ends; a new one slides down into place, a leaving one slides
/// back up out of it as the rest close over it (Design/Motion.swift: nothing only fades). The
/// call's panel hands off on 240 ms, sliding in from its edge and back out to it.
enum Glide {
    /// GLIDE_MS and MOVE_EASING.
    static let move = Animation.timingCurve(0.4, 0, 0.2, 1, duration: 0.3)
    /// HANDOFF: the call's panel arriving or leaving.
    static let handoff = Animation.timingCurve(0.2, 0, 0, 1, duration: 0.24)

    /// A row coming (down into place) or going (back up out of it).
    @MainActor static var row: AnyTransition { .row }

    /// A small part of a row, like a room's faces: up into its slot, growing, and back down.
    @MainActor static var face: AnyTransition { .face }

    /// The call's panel: in from its edge, and back out to it, its opacity only at the ends.
    @MainActor static func panel(_ edge: Edge) -> AnyTransition {
        .edge(edge, enter: Motion.reduced ? Motion.still : handoff, exit: Motion.reduced ? Motion.still : handoff)
    }
}
