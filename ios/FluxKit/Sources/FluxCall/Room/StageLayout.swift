import Foundation

/// How the call's stage lays out its faces: src/components/voice/stageLayout.ts, rule for rule, in
/// points. Faces take their size from the headcount (112 alone, 96 up to four, 80 for six, 72 for
/// nine, 64 for a dozen) and step down to 48 while their rows don't fit the space, rows kept as
/// even as they can be. Under a stream they are one strip of 40-point faces whose columns narrow
/// from 72 to 56 to keep everyone in sight, and slide sideways past that.
///
/// The phone takes the same numbers. Its width fits three columns of 88 with the desktop's 24
/// between them, so its rows are of three where the desktop's are of up to six: 1 to 12 people fit
/// the smallest iPhone (375 x 667) without scrolling, a dozen as four rows of three.
public enum StageLayout {
    /// Between faces, across and down.
    public static let gap: Double = 24
    /// Each face's column: its size, but never narrower than this, so names have room.
    public static let column: Double = 88
    /// Under a face: the gap (8) and its name's line (18).
    public static let nameSpace: Double = 26
    /// Between a face and its name.
    public static let nameGap: Double = 8
    /// Every size a face can take, largest first.
    public static let sizes: [Double] = [112, 96, 80, 72, 64, 56, 48]
    /// Up to this many share one row, unless the room is small enough for one row.
    public static let maxPerRow = 6

    /// With a stream on the stage: a strip of small faces under it.
    public static let stripFace: Double = 40
    public static let stripGap: Double = 12
    public static let stripColumn: Double = 72
    /// The narrowest a strip's column gets before the strip slides sideways instead.
    public static let stripMinColumn: Double = 56
    /// Under a strip's face: the gap (4) and its name's line (16).
    public static let stripNameGap: Double = 4
    public static let stripNameLine: Double = 16

    public struct Fit: Equatable, Sendable {
        /// The faces' diameter.
        public let size: Double
        /// How many to a row: rows as even as they can be (six as one row, seven as four over three).
        public let perRow: Int

        public init(size: Double, perRow: Int) {
            self.size = size
            self.perRow = perRow
        }

        /// How wide each face's column is.
        public var column: Double { max(size, StageLayout.column) }

        /// How many rows `count` faces take.
        public func rows(_ count: Int) -> Int { Int((Double(max(1, count)) / Double(perRow)).rounded(.up)) }

        /// The faces' block: `count` of them in rows, names included.
        public func height(_ count: Int) -> Double {
            let rows = Double(rows(count))
            return rows * (size + StageLayout.nameSpace) + (rows - 1) * StageLayout.gap
        }

        public func width(_ count: Int) -> Double {
            let across = Double(min(perRow, max(1, count)))
            return across * column + (across - 1) * StageLayout.gap
        }
    }

    /// The face size the headcount asks for, before the space has a say.
    public static func size(for count: Int) -> Double {
        if count <= 1 { return 112 }
        if count <= 4 { return 96 }
        if count <= 6 { return 80 }
        if count <= 9 { return 72 }
        return 64
    }

    /// The largest face, no larger than the headcount asks, whose rows fit `width` x `height`.
    public static func fit(count: Int, width: Double, height: Double) -> Fit {
        let n = max(1, count)
        for size in sizes where size <= Self.size(for: n) {
            let column = max(size, Self.column)
            let fits = max(1, Int(((width + gap) / (column + gap)).rounded(.down)))
            let rows = Int((Double(n) / Double(min(fits, n <= 4 ? n : maxPerRow))).rounded(.up))
            let perRow = Int((Double(n) / Double(rows)).rounded(.up))
            if Double(rows) * (size + nameSpace) + Double(rows - 1) * gap <= height { return Fit(size: size, perRow: perRow) }
        }
        // Even the smallest faces don't fit: as many to a row as the width takes, and the stage scrolls.
        let size = sizes[sizes.count - 1]
        return Fit(size: size, perRow: min(n, max(1, Int(((width + gap) / (column + gap)).rounded(.down)))))
    }

    /// A strip's column for `count` faces in `width`: 72, narrowing to 56 to keep them all in sight.
    public static func stripColumn(count: Int, width: Double) -> Double {
        let n = Double(max(1, count))
        let fit = ((width - (n - 1) * stripGap) / n).rounded(.down)
        return min(stripColumn, max(stripMinColumn, fit))
    }

    /// Where each of `count` faces sits on a stage `width` x `height`, by its column's top left, in
    /// rows centered across and the block centered down while it fits (from the top when it
    /// doesn't, for the stage to scroll); and the block's height.
    public static func places(count: Int, fit: Fit, width: Double, height: Double) -> (points: [(x: Double, y: Double)], height: Double) {
        guard count > 0 else { return ([], 0) }
        let block = fit.height(count)
        let top = max(0, (height - block) / 2)
        var points: [(x: Double, y: Double)] = []
        for index in 0..<count {
            let row = index / fit.perRow
            let inRow = min(fit.perRow, count - row * fit.perRow)
            let rowWidth = Double(inRow) * fit.column + Double(inRow - 1) * gap
            let left = (width - rowWidth) / 2
            let x = left + Double(index % fit.perRow) * (fit.column + gap)
            let y = top + Double(row) * (fit.size + nameSpace + gap)
            points.append((x, y))
        }
        return (points, max(block, height))
    }
}
