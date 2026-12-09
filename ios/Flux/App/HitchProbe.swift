#if DEBUG
import QuartzCore
import SwiftUI
import UIKit

/// Debug builds, `-FluxHitchProbe YES`: counts frames the main thread delivered late while the
/// screen moved, as Instruments' hitch time ratio counts them: each frame that came more than half
/// a frame after its time adds how late it was. The UI tests' HitchTests read it before and after
/// a scroll or a push (`hitch-probe`), since the simulator gives XCTest's hitch metrics no numbers.
@MainActor
final class HitchProbe {
    static let shared = HitchProbe()
    static var enabled: Bool { UserDefaults.standard.bool(forKey: "FluxHitchProbe") }

    /// Late time, in milliseconds, and how many frames were late, since launch.
    private(set) var lateMs = 0.0
    private(set) var hitches = 0
    /// Frames counted, and the time they covered, in milliseconds.
    private(set) var frames = 0
    private(set) var spanMs = 0.0
    private var link: CADisplayLink?
    private var last: CFTimeInterval?
    private var target: Target?

    /// The display link's target (CADisplayLink holds it strongly; it holds the probe weakly).
    @MainActor
    private final class Target: NSObject {
        weak var probe: HitchProbe?
        @objc func tick(_ link: CADisplayLink) {
            probe?.tick(link)
        }
    }

    func start() {
        guard link == nil else { return }
        let target = Target()
        target.probe = self
        let link = CADisplayLink(target: target, selector: #selector(Target.tick))
        link.add(to: .main, forMode: .common)
        self.target = target
        self.link = link
    }

    private func tick(_ link: CADisplayLink) {
        defer { last = link.timestamp }
        guard let last else { return }
        let interval = link.timestamp - last
        let frame = link.duration > 0 ? link.duration : 1.0 / 60
        // A pause longer than a quarter second is the app idle or in the background, not a hitch.
        guard interval < 0.25 else { return }
        frames += 1
        spanMs += interval * 1000
        if interval > frame * 1.5 {
            hitches += 1
            lateMs += (interval - frame) * 1000
        }
    }

    var summary: String {
        String(format: "late=%.1f;hitches=%d;frames=%d;span=%.1f", lateMs, hitches, frames, spanMs)
    }
}

/// The probe's numbers as an accessibility element that reads them when asked, so nothing
/// redraws each frame to show them.
struct HitchProbeView: UIViewRepresentable {
    final class Element: UIView {
        override var accessibilityLabel: String? {
            get { MainActor.assumeIsolated { HitchProbe.shared.summary } }
            set {}
        }
    }

    func makeUIView(context: Context) -> Element {
        let view = Element()
        view.isAccessibilityElement = true
        view.accessibilityIdentifier = "hitch-probe"
        HitchProbe.shared.start()
        return view
    }

    func updateUIView(_ view: Element, context: Context) {}
}
#endif
