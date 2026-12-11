import AVKit
import SwiftUI
import UIKit

/// What turns the app may make: portrait, as everywhere (docs/DESIGN.md, "iPhone"), except while a
/// stream fills the screen, which turns with the phone and can be turned to landscape on its own.
@MainActor
enum OrientationLock {
    static private(set) var mask: UIInterfaceOrientationMask = .portrait

    /// While a stream is on screen: any way up but upside down.
    static func allowLandscape(_ allow: Bool) {
        mask = allow ? .allButUpsideDown : .portrait
        apply(allow ? nil : .portrait)
    }

    /// Turns the screen to `orientations` now (the viewer's full screen button).
    static func turn(to orientations: UIInterfaceOrientationMask) {
        apply(orientations)
    }

    private static func apply(_ orientations: UIInterfaceOrientationMask?) {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        for scene in scenes {
            // Every controller in front asks again: the full screen cover's own, not only the root's.
            for window in scene.windows {
                var controller = window.rootViewController
                while let current = controller {
                    current.setNeedsUpdateOfSupportedInterfaceOrientations()
                    controller = current.presentedViewController
                }
            }
            if let orientations {
                scene.requestGeometryUpdate(.iOS(interfaceOrientations: orientations)) { _ in }
            }
        }
    }

    static var isLandscape: Bool {
        (UIApplication.shared.connectedScenes.first as? UIWindowScene)?.effectiveGeometry.interfaceOrientation.isLandscape ?? false
    }
}

/// Picture in picture for the watched stream: the stream's own display layer, in the system's
/// floating window, which goes on while the app is in the background and the call goes on. Its
/// restore button opens the stream full screen again; closing it stops watching.
@MainActor
final class StreamPictureInPicture: NSObject, ObservableObject {
    @Published private(set) var active = false
    @Published private(set) var possible = false
    private var controller: AVPictureInPictureController?
    private weak var layer: AVSampleBufferDisplayLayer?
    private var possibleWatch: NSKeyValueObservation?
    var onRestore: (() -> Void)?
    var onClose: (() -> Void)?
    private var restoring = false

    /// The layer to float: the watched stream's. A new stream gets a new controller.
    func use(_ layer: AVSampleBufferDisplayLayer?) {
        guard layer !== self.layer else { return }
        controller?.stopPictureInPicture()
        controller = nil
        possibleWatch = nil
        self.layer = layer
        possible = false
        guard let layer, AVPictureInPictureController.isPictureInPictureSupported() else { return }
        let controller = AVPictureInPictureController(contentSource: .init(sampleBufferDisplayLayer: layer, playbackDelegate: self))
        controller.delegate = self
        // Leaving the app while watching floats the stream.
        controller.canStartPictureInPictureAutomaticallyFromInline = true
        controller.requiresLinearPlayback = true
        self.controller = controller
        possibleWatch = Self.watchPossible(controller) { [weak self] possible in
            Task { @MainActor in self?.possible = possible }
        }
    }

    func start() {
        controller?.startPictureInPicture()
    }

    /// KVO calls back on whatever thread changed the value: made outside the main actor.
    private nonisolated static func watchPossible(_ controller: AVPictureInPictureController,
                                                  _ changed: @escaping @Sendable (Bool) -> Void) -> NSKeyValueObservation {
        controller.observe(\.isPictureInPicturePossible, options: [.initial, .new]) { controller, _ in
            changed(controller.isPictureInPicturePossible)
        }
    }

    func stop() {
        controller?.stopPictureInPicture()
    }
}

extension StreamPictureInPicture: AVPictureInPictureSampleBufferPlaybackDelegate, AVPictureInPictureControllerDelegate {
    // A live stream: no pause, no timeline.
    nonisolated func pictureInPictureController(_ controller: AVPictureInPictureController, setPlaying playing: Bool) {}

    nonisolated func pictureInPictureControllerTimeRangeForPlayback(_ controller: AVPictureInPictureController) -> CMTimeRange {
        CMTimeRange(start: .negativeInfinity, duration: .positiveInfinity)
    }

    nonisolated func pictureInPictureControllerIsPlaybackPaused(_ controller: AVPictureInPictureController) -> Bool { false }

    nonisolated func pictureInPictureController(_ controller: AVPictureInPictureController, didTransitionToRenderSize newRenderSize: CMVideoDimensions) {}

    nonisolated func pictureInPictureController(_ controller: AVPictureInPictureController, skipByInterval skipInterval: CMTime) async {}

    nonisolated func pictureInPictureControllerDidStartPictureInPicture(_ controller: AVPictureInPictureController) {
        Task { @MainActor in self.active = true }
    }

    nonisolated func pictureInPictureController(_ controller: AVPictureInPictureController,
                                                restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void) {
        // Called on the main thread: the viewer comes back, and the window may go.
        MainActor.assumeIsolated {
            self.restoring = true
            self.onRestore?()
        }
        completionHandler(true)
    }

    nonisolated func pictureInPictureControllerDidStopPictureInPicture(_ controller: AVPictureInPictureController) {
        Task { @MainActor in
            self.active = false
            // Closed from its own window (not restored): watching ends with it.
            if !self.restoring { self.onClose?() }
            self.restoring = false
        }
    }
}

/// The call's sheets and the stream viewer, over everything the app shows (HomeShell).
struct RoomOverlays: ViewModifier {
    @ObservedObject var media: RoomMedia

    func body(content: Self.Content) -> some View {
        content
            .sheet(item: $media.panel) { panel in
                RoomPanel(media: media, start: panel)
            }
            // Over Home; over the room's sheet the sheet shows it (the stage's stream).
            .fullScreenCover(isPresented: Binding(get: { media.viewing != nil && media.screen != nil && media.panel == nil },
                                                  set: { if !$0 { media.closeViewer() } })) {
                if let screen = media.screen, let member = media.viewing {
                    StreamViewer(media: media, screen: screen, pip: media.pip, member: member)
                }
            }
    }
}

extension View {
    /// The call's room sheet (streams, music, sounds) and the full screen stream viewer.
    func roomOverlays(_ media: RoomMedia) -> some View {
        modifier(RoomOverlays(media: media))
    }
}
