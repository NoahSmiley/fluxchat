import Testing
@testable import FluxCall

/// The call's stage, laid out by the desktop's rules (src/components/voice/stageLayout.ts) with
/// the desktop's own cases (callMath.test.ts), then the phone's: the stage in the room's panel on
/// the smallest iPhone and on an iPhone 17 Pro, as measured in the simulator.
@Suite struct StageLayoutTests {
    // The desktop's stage in its default window and its smallest, with the room's music strip.
    static let large = (w: 928.0, h: 546.0)
    static let small = (w: 588.0, h: 306.0)
    // The phone's, measured in the simulator: the room sheet's Voice tab less the stage's 16 of
    // padding, on an iPhone SE (375 x 667, the smallest the app runs on) with the room's track
    // under the stage and without it, and on an iPhone 17 Pro with it.
    static let se = (w: 343.0, h: 418.0)
    static let seNoMusic = (w: 343.0, h: 486.0)
    static let pro = (w: 370.0, h: 481.0)

    static func rows(_ count: Int, _ box: (w: Double, h: Double)) -> [Int] {
        let perRow = StageLayout.fit(count: count, width: box.w, height: box.h).perRow
        return (0..<Int((Double(count) / Double(perRow)).rounded(.up))).map { min(perRow, count - $0 * perRow) }
    }

    static func fits(_ count: Int, _ box: (w: Double, h: Double)) -> Bool {
        let fit = StageLayout.fit(count: count, width: box.w, height: box.h)
        return fit.height(count) <= box.h && fit.width(count) <= box.w
    }

    @Test func sizeFollowsTheHeadcount() {
        #expect([1, 2, 4, 5, 6, 7, 9, 10, 12].map(StageLayout.size(for:)) == [112, 96, 96, 80, 80, 72, 72, 64, 64])
        for n in [1, 3, 6, 9, 12] {
            #expect(StageLayout.fit(count: n, width: Self.large.w, height: Self.large.h).size == StageLayout.size(for: n))
        }
    }

    @Test func rowsStayEvenOnTheDesktop() {
        #expect(Self.rows(1, Self.large) == [1])
        #expect(Self.rows(4, Self.large) == [4])
        #expect(Self.rows(6, Self.large) == [6])
        #expect(Self.rows(7, Self.large) == [4, 3])
        #expect(Self.rows(9, Self.large) == [5, 4])
        #expect(Self.rows(12, Self.large) == [6, 6])
    }

    @Test func aDozenFitsTheDesktopsSmallestWindow() {
        for n in 1...12 {
            #expect(Self.fits(n, Self.small))
            #expect(Self.fits(n, Self.large))
        }
        #expect(StageLayout.fit(count: 12, width: Self.small.w, height: Self.small.h) == .init(size: 56, perRow: 4))
        #expect(StageLayout.fit(count: 3, width: Self.small.w, height: Self.small.h) == .init(size: 96, perRow: 3))
    }

    @Test func theStripNarrowsThenSlides() {
        #expect(StageLayout.stripColumn(count: 6, width: 944) == 72)
        #expect(StageLayout.stripColumn(count: 12, width: 944) == 67)
        #expect(StageLayout.stripColumn(count: 6, width: 604) == 72)
        #expect(StageLayout.stripColumn(count: 12, width: 604) == 56)
    }

    @Test func noSmallerThan48() {
        #expect(StageLayout.fit(count: 12, width: Self.small.w, height: 200).size == 48)
        #expect(StageLayout.fit(count: 30, width: Self.small.w, height: Self.small.h).size == 48)
        #expect(!Self.fits(30, Self.small))
    }

    // MARK: The phone

    /// Three columns across a phone: 4 as two over two, 7 as three, three and one.
    @Test func rowsOfThreeOnAPhone() {
        #expect(Self.rows(3, Self.se) == [3])
        #expect(Self.rows(4, Self.se) == [2, 2])
        #expect(Self.rows(5, Self.se) == [3, 2])
        #expect(Self.rows(6, Self.se) == [3, 3])
        #expect(Self.rows(7, Self.se) == [3, 3, 1])
        #expect(Self.rows(9, Self.se) == [3, 3, 3])
        #expect(Self.rows(12, Self.se) == [3, 3, 3, 3])
    }

    /// 1 to 12 fit the smallest iPhone without scrolling, at the headcount's sizes but a dozen with
    /// the room's music under them, which steps down to 56.
    @Test func aDozenFitsTheSmallestIPhone() {
        for n in 1...12 {
            #expect(Self.fits(n, Self.se), "\(n) on an SE with music")
            #expect(Self.fits(n, Self.seNoMusic), "\(n) on an SE")
            #expect(Self.fits(n, Self.pro), "\(n) on a 17 Pro")
        }
        #expect([1, 3, 6, 9, 12].map { StageLayout.fit(count: $0, width: Self.se.w, height: Self.se.h).size } == [112, 96, 80, 72, 56])
        #expect([1, 3, 6, 9, 12].map { StageLayout.fit(count: $0, width: Self.seNoMusic.w, height: Self.seNoMusic.h).size } == [112, 96, 80, 72, 64])
        #expect([1, 3, 6, 9, 12].map { StageLayout.fit(count: $0, width: Self.pro.w, height: Self.pro.h).size } == [112, 96, 80, 72, 64])
    }

    /// A phone's strip keeps five in sight at 56 and slides past that.
    @Test func aPhonesStrip() {
        #expect(StageLayout.stripColumn(count: 4, width: 343) == 72)
        #expect(StageLayout.stripColumn(count: 5, width: 343) == 59)
        #expect(StageLayout.stripColumn(count: 6, width: 343) == 56)
    }

    /// Rows centered across, the last one too, and the block centered down while it fits.
    @Test func placesCenterTheRows() {
        let fit = StageLayout.fit(count: 5, width: 343, height: 486)
        let (points, height) = StageLayout.places(count: 5, fit: fit, width: 343, height: 486)
        #expect(fit == .init(size: 80, perRow: 3))
        #expect(height == 486)
        // Three of 88 with 24 between: 312 wide, 15.5 in from each side; the second row's two, 100.
        #expect(points.map(\.x) == [15.5, 127.5, 239.5, 71.5, 183.5])
        // Two rows of 80 + 26 and a 24 gap: 236 tall, 125 down.
        #expect(points.map(\.y) == [125, 125, 125, 255, 255])
    }
}
