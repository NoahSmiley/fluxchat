import SwiftUI

/// The Flux mark (a ring with two diagonal arrows), drawn from the same 100x100 geometry as the
/// desktop FluxLogo.tsx SVG, in the current foreground style.
struct FluxLogoView: View {
    var size: CGFloat = 40

    var body: some View {
        Canvas { context, canvasSize in
            let s = min(canvasSize.width, canvasSize.height) / 100

            // Ring: outer radius 24, inner radius 14, even-odd filled.
            var ring = Path()
            ring.addEllipse(in: CGRect(x: 26 * s, y: 26 * s, width: 48 * s, height: 48 * s))
            ring.addEllipse(in: CGRect(x: 36 * s, y: 36 * s, width: 28 * s, height: 28 * s))
            context.fill(ring, with: .foreground, style: FillStyle(eoFill: true))

            let arrows: [(line: (CGPoint, CGPoint), head: [CGPoint])] = [
                ((CGPoint(x: 68, y: 32), CGPoint(x: 80, y: 20)), [CGPoint(x: 74, y: 18), CGPoint(x: 82, y: 18), CGPoint(x: 82, y: 26)]),
                ((CGPoint(x: 32, y: 68), CGPoint(x: 20, y: 80)), [CGPoint(x: 18, y: 74), CGPoint(x: 18, y: 82), CGPoint(x: 26, y: 82)]),
            ]
            for arrow in arrows {
                var line = Path()
                line.move(to: arrow.line.0.scaled(by: s))
                line.addLine(to: arrow.line.1.scaled(by: s))
                context.stroke(line, with: .foreground, style: StrokeStyle(lineWidth: 3.5 * s, lineCap: .round))

                var head = Path()
                head.addLines(arrow.head.map { $0.scaled(by: s) })
                head.closeSubpath()
                context.fill(head, with: .foreground)
            }
        }
        .frame(width: size, height: size)
    }
}

private extension CGPoint {
    func scaled(by factor: CGFloat) -> CGPoint {
        CGPoint(x: x * factor, y: y * factor)
    }
}

#Preview {
    VStack(spacing: 24) {
        FluxLogoView(size: 24)
        FluxLogoView(size: 40)
        FluxLogoView(size: 80)
    }
    .foregroundStyle(.white)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Theme.bgPrimary)
}
