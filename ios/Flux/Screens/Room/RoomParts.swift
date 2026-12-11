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
