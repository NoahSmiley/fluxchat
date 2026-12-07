import AVFoundation
import AVKit
import QuickLook
import SwiftUI
import UIKit

/// A picture full screen: pinch or double-tap to zoom, swipe down to close, share to save it.
struct ImageViewer: View {
    let url: URL
    let title: String
    @Environment(\.dismiss) private var dismiss
    @State private var image: UIImage?
    @State private var failed = false
    /// How far a swipe down has gone, from 0 to 1: the backdrop and controls fade with it.
    @State private var pulled: CGFloat = 0

    var body: some View {
        ZStack {
            Color.black.opacity(Double(1 - pulled * 0.7)).ignoresSafeArea()
            if let image {
                ZoomingImage(image: image, pulled: { pulled = $0 }, close: { dismiss() })
                    .ignoresSafeArea()
                    .accessibilityLabel(title)
            } else if failed {
                Text("Couldn't load this picture.")
                    .type(.md)
                    .foregroundStyle(Theme.textSecondary)
            } else {
                DelayedSpinner()
            }
        }
        .overlay(alignment: .top) {
            HStack {
                Button { dismiss() } label: {
                    IconView(icon: .close, size: 20)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Close")
                .accessibilityIdentifier("viewer-close")
                Spacer()
                if let image {
                    ShareLink(item: Image(uiImage: image), preview: SharePreview(title, image: Image(uiImage: image))) {
                        IconView(icon: .share, size: 20)
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("Share")
                }
            }
            .foregroundStyle(Theme.textPrimary)
            .padding(.horizontal, 8)
            .opacity(Double(1 - pulled * 2))
        }
        .statusBarHidden()
        .task(id: url) {
            // The original, decoded no larger than a zoomed-in screen needs.
            image = await ImageStore.shared.load(url, maxPixel: 4096)
            failed = image == nil
        }
    }
}

/// A scroll view that zooms its picture, and lets a swipe down close it when not zoomed in.
private struct ZoomingImage: UIViewRepresentable {
    let image: UIImage
    let pulled: (CGFloat) -> Void
    let close: () -> Void

    func makeUIView(context: Context) -> ZoomView {
        ZoomView(image: image)
    }

    func updateUIView(_ view: ZoomView, context: Context) {
        view.pulled = pulled
        view.close = close
    }

    final class ZoomView: UIView, UIScrollViewDelegate, UIGestureRecognizerDelegate {
        private let scroll = UIScrollView()
        private let picture: UIImageView
        var pulled: (CGFloat) -> Void = { _ in }
        var close: () -> Void = {}

        init(image: UIImage) {
            picture = UIImageView(image: image)
            super.init(frame: .zero)
            picture.contentMode = .scaleAspectFit
            scroll.delegate = self
            scroll.maximumZoomScale = 4
            scroll.showsVerticalScrollIndicator = false
            scroll.showsHorizontalScrollIndicator = false
            scroll.contentInsetAdjustmentBehavior = .never
            scroll.addSubview(picture)
            addSubview(scroll)
            let doubleTap = UITapGestureRecognizer(target: self, action: #selector(doubleTapped(_:)))
            doubleTap.numberOfTapsRequired = 2
            scroll.addGestureRecognizer(doubleTap)
            let pan = UIPanGestureRecognizer(target: self, action: #selector(panned(_:)))
            pan.delegate = self
            addGestureRecognizer(pan)
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        override func layoutSubviews() {
            super.layoutSubviews()
            guard scroll.frame.size != bounds.size else { return }
            scroll.frame = bounds
            scroll.zoomScale = 1
            picture.frame = bounds
            scroll.contentSize = bounds.size
        }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? { picture }

        @objc private func doubleTapped(_ tap: UITapGestureRecognizer) {
            if scroll.zoomScale > 1 {
                scroll.setZoomScale(1, animated: true)
            } else {
                let point = tap.location(in: picture)
                let size = CGSize(width: bounds.width / 2.5, height: bounds.height / 2.5)
                scroll.zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height), animated: true)
            }
        }

        /// Only a mostly downward swipe on a picture that isn't zoomed in.
        override func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
            guard let pan = gesture as? UIPanGestureRecognizer, scroll.zoomScale <= 1 else { return false }
            let velocity = pan.velocity(in: self)
            return velocity.y > abs(velocity.x)
        }

        func gestureRecognizer(_ gesture: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            true
        }

        @objc private func panned(_ pan: UIPanGestureRecognizer) {
            let distance = max(0, pan.translation(in: self).y)
            switch pan.state {
            case .changed:
                scroll.transform = CGAffineTransform(translationX: 0, y: distance)
                pulled(min(1, distance / 300))
            case .ended, .cancelled:
                if distance > 120 || pan.velocity(in: self).y > 900 {
                    close()
                } else {
                    UIView.animate(withDuration: 0.25) { self.scroll.transform = .identity }
                    pulled(0)
                }
            default:
                break
            }
        }
    }
}

/// UIKit's own players and previews, shown over whatever is on screen: they bring their close
/// button, swipe to dismiss and share.
@MainActor
enum Presenter {
    private static var preview: FilePreview?

    private static var top: UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        var top = (scenes.first { $0.activationState == .foregroundActive } ?? scenes.first)?.keyWindow?.rootViewController
        while let next = top?.presentedViewController, !next.isBeingDismissed { top = next }
        return top
    }

    /// A video, full screen. Sound plays even with the ring switch on silent, as video apps do;
    /// closing it hands audio back to whatever was playing.
    static func play(_ url: URL) {
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        let controller = FullScreenPlayer()
        controller.player = AVPlayer(url: url)
        controller.player?.isMuted = AppConfig.silent
        controller.allowsPictureInPicturePlayback = false
        top?.present(controller, animated: true) { controller.player?.play() }
    }

    /// A file in Quick Look, which reads most documents and offers Share and Save to Files.
    static func preview(_ file: URL) {
        let source = FilePreview(url: file)
        preview = source
        let controller = QLPreviewController()
        controller.dataSource = source
        top?.present(controller, animated: true)
    }
}

final class FullScreenPlayer: AVPlayerViewController {
    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        guard isBeingDismissed || presentingViewController == nil else { return }
        player?.pause()
        player = nil
        AudioSessionDefaults.restore()
    }
}

final class FilePreview: NSObject, QLPreviewControllerDataSource {
    let url: URL

    init(url: URL) {
        self.url = url
    }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
        url as NSURL
    }
}

enum AudioSessionDefaults {
    /// Muted GIFs play in the list; they must never stop someone's music. Videos switch to
    /// playback while open (Presenter.play) and come back here.
    static func restore() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.ambient)
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
    }
}

/// Files opened from messages, downloaded once into the caches folder under their own names
/// (Quick Look shows the name and shares the file as it is).
enum FileDownloads {
    struct Failed: Error {}

    static func fetch(_ file: AttachmentFile) async throws -> URL {
        let folder = URL.cachesDirectory.appending(path: "files/\(file.attachment.id)")
        let name = file.attachment.filename
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: ":", with: "-")
        let destination = folder.appending(path: name.hasPrefix(".") || name.isEmpty ? "file" + name : name)
        if FileManager.default.fileExists(atPath: destination.path) { return destination }
        let (downloaded, response) = try await URLSession.shared.download(from: file.url)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw Failed() }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try? FileManager.default.removeItem(at: destination)
        try FileManager.default.moveItem(at: downloaded, to: destination)
        return destination
    }
}
