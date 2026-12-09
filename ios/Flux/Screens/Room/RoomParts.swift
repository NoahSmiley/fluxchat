import SwiftUI

/// The desktop's solid accent Badge saying "Live" (Badge.css, `data-variant="solid"`): 18 tall,
/// 6 across, the extra-small step at medium weight, the accent under on-accent text.
struct LiveBadge: View {
    var body: some View {
        Text("Live")
            .type(.xs, .medium)
            .foregroundStyle(Theme.onAccent)
            .padding(.horizontal, 6)
            .frame(height: 18)
            .background(RoundedRectangle(cornerRadius: Theme.radiusXS).fill(Theme.accent))
            .fixedSize()
    }
}

/// YouTube's mark as the desktop draws it (src/components/music/SourceIcons.tsx), on its 24 grid:
/// the rounded player, the triangle cut out of it.
struct YouTubeGlyph: View {
    var body: some View {
        Canvas { context, size in
            let s = min(size.width, size.height) / 24
            var player = Path()
            player.addRoundedRect(in: CGRect(x: 0, y: 3.545 * s, width: 24 * s, height: 16.91 * s), cornerSize: CGSize(width: 5 * s, height: 5 * s),
                                  style: .continuous)
            var play = Path()
            play.move(to: CGPoint(x: 9.545 * s, y: 15.568 * s))
            play.addLine(to: CGPoint(x: 9.545 * s, y: 8.432 * s))
            play.addLine(to: CGPoint(x: 15.818 * s, y: 12 * s))
            play.closeSubpath()
            player.addPath(play)
            context.fill(player, with: .foreground, style: FillStyle(eoFill: true))
        }
        .accessibilityHidden(true)
    }
}

/// The desktop's motion tokens (src/styles/base.css): durations by what moves, eased out when
/// arriving and in when leaving (at 0.7 of the time), and in and out when moving. Reduced motion
/// holds every one to 90 ms, as the desktop does.
@MainActor
enum RoomMotion {
    enum Step {
        /// --dur-1: hover, press.
        case press
        /// --dur-2: menus, popovers, toggles.
        case menus
        /// --dur-3: modals, panels.
        case panels
        /// --dur-4: layout changes.
        case layout

        @MainActor var seconds: Double {
            if UIAccessibility.isReduceMotionEnabled { return 0.09 }
            switch self {
            case .press: return 0.09
            case .menus: return 0.15
            case .panels: return 0.22
            case .layout: return 0.32
            }
        }
    }

    /// --ease-out: cubic-bezier(0.16, 1, 0.3, 1).
    static func `in`(_ step: Step) -> Animation { .timingCurve(0.16, 1, 0.3, 1, duration: step.seconds) }
    /// --ease-in: cubic-bezier(0.4, 0, 1, 1), at the exit's 0.7.
    static func out(_ step: Step) -> Animation { .timingCurve(0.4, 0, 1, 1, duration: step.seconds * 0.7) }
    /// --ease-in-out: cubic-bezier(0.65, 0, 0.35, 1).
    static func moving(_ step: Step) -> Animation { .timingCurve(0.65, 0, 0.35, 1, duration: step.seconds) }
}
