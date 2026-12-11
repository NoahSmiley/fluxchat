import SwiftUI

/// The desktop's glide (src/lib/glide.ts): rooms, the people in them, "Create room" and the call's
/// panel come and go together. Moves are Motion's (GLIDE_MS is DURATION.enter on EASE_ENTER); a
/// new row drops into place and a leaving one slides back up as the rest close over it
/// (Design/Motion.swift). The call's panel keeps the handoff's own measured timing: 240 ms on a
/// curve that moves from the first frame, sliding in from its edge and back out to it.
enum Glide {
    /// HANDOFF: the call's panel arriving or leaving.
    static let handoff = Animation.timingCurve(0.2, 0, 0, 1, duration: 0.24)

    /// The call's panel: in from its edge, and back out to it.
    @MainActor static func panel(_ edge: Edge) -> AnyTransition {
        .edge(edge, enter: Motion.reduced ? Motion.still : handoff, exit: Motion.reduced ? Motion.still : handoff)
    }
}
