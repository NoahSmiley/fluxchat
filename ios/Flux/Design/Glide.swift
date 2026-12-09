import SwiftUI

/// The desktop's glide (src/lib/glide.ts): rooms, the people in them, "Create room" and the call's
/// panel come and go on one duration and curve, so the pieces move as one. Things that move slide
/// home in 300 ms, smooth at both ends; a new one fades in over 220 ms after 60, rising 8 points;
/// a leaving one fades fast, in 140, so what takes its place shows through at once. The call's
/// panel hands off on 240 ms. Under Reduce Motion, SwiftUI keeps only the fades.
enum Glide {
    /// GLIDE_MS and MOVE_EASING.
    static let move = Animation.timingCurve(0.4, 0, 0.2, 1, duration: 0.3)
    /// FADE_IN.
    static let fadeIn = Animation.timingCurve(0.2, 0, 0, 1, duration: 0.22).delay(0.06)
    /// FADE_OUT.
    static let fadeOut = Animation.timingCurve(0.2, 0, 0, 1, duration: 0.14)
    /// HANDOFF: the call's panel arriving or leaving.
    static let handoff = Animation.timingCurve(0.2, 0, 0, 1, duration: 0.24)

    /// A row coming (fading in as it rises 8 points) or going (fading out where it was).
    @MainActor static var row: AnyTransition { .asymmetric(
        insertion: .opacity.combined(with: .offset(y: 8)).animation(fadeIn),
        removal: .opacity.animation(fadeOut)
    ) }

    /// Only a fade, in and out (a small part of a row, like a room's faces).
    @MainActor static var fade: AnyTransition { .asymmetric(insertion: .opacity.animation(fadeIn), removal: .opacity.animation(fadeOut)) }

    /// The call's panel: up from its edge, and back down.
    static func panel(_ edge: Edge) -> AnyTransition {
        .move(edge: edge).combined(with: .opacity).animation(handoff)
    }
}
