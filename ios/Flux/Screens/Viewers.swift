import AVFoundation
import AVKit
import Photos
import QuickLook
import SwiftUI
import UIKit

/// A picture in the viewer: where it is, what it is called, and whether it is a file of the
/// channel's (which Save keeps as it was sent) or an embed's.
struct GalleryItem: Identifiable, Equatable {
    let url: URL
    let title: String

    var id: URL { url }
}

/// The channel's pictures full screen, the one tapped first: swipe sideways through them, pinch
/// or double-tap to zoom, swipe down to close; Save puts one in Photos, Share hands it on. The
/// desktop's viewer shows one picture (ImageViewer.tsx); a phone's goes through them, as Photos does.
struct ImageViewer: View {
    let items: [GalleryItem]
    @State var index: Int
    @Environment(\.dismiss) private var dismiss
    @State private var images: [URL: UIImage] = [:]
    @State private var failed: Set<URL> = []
    /// How far a swipe down has gone, from 0 to 1: the backdrop and controls fade with it.
    @State private var pulled: CGFloat = 0
    @State private var saved: String?

    init(items: [GalleryItem], index: Int) {
        self.items = items
        _index = State(initialValue: min(max(0, index), max(0, items.count - 1)))
    }

    /// One picture, as an embed's is shown.
    init(url: URL, title: String) {
        self.init(items: [GalleryItem(url: url, title: title)], index: 0)
    }

    private var current: GalleryItem? { items.indices.contains(index) ? items[index] : nil }

    var body: some View {
        ZStack {
            Color.black.opacity(Double(1 - pulled * 0.7)).ignoresSafeArea()
            TabView(selection: $index) {
                ForEach(Array(items.enumerated()), id: \.element.id) { offset, item in
                    page(item).tag(offset)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .ignoresSafeArea()
        }
        .overlay(alignment: .top) { bar.opacity(Double(1 - pulled * 2)) }
        .overlay(alignment: .bottom) {
            if let saved {
                Text(saved)
                    .type(.sm, .medium)
                    .foregroundStyle(Theme.textPrimary)
                    .padding(.horizontal, 14)
                    .frame(height: 36)
                    .background(Capsule().fill(Theme.bgTertiary))
                    .padding(.bottom, 24)
                    // Up from the bottom edge it lives on, and back down into it.
                    .transition(.slide(.bottom, by: Motion.Travel.pane))
            }
        }
        .statusBarHidden()
        .task(id: index) {
            // This one, and the ones either side, so a swipe finds them ready.
            for offset in [index, index + 1, index - 1] where items.indices.contains(offset) {
                await load(items[offset].url)
            }
        }
    }

    @ViewBuilder
    private func page(_ item: GalleryItem) -> some View {
        if let image = images[item.url] {
            ZoomingImage(image: image, pulled: { pulled = $0 }, close: { dismiss() })
                .accessibilityLabel(item.title)
        } else if failed.contains(item.url) {
            Text("Image unavailable")
                .type(.md)
                .foregroundStyle(Theme.textSecondary)
        } else {
            DelayedSpinner()
        }
    }

    private var bar: some View {
        HStack(spacing: 4) {
            Button { dismiss() } label: {
                IconView(icon: .close, size: 20)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Close")
            .accessibilityIdentifier("viewer-close")
            Spacer()
            if items.count > 1 {
                Text("\(index + 1) of \(items.count)")
                    .type(.sm, .medium)
                    .monospacedDigit()
                    .accessibilityIdentifier("viewer-position")
            }
            Spacer()
            if let current, let image = images[current.url] {
                Button { save(current) } label: {
                    IconView(icon: .imageDown, size: 20)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                // The desktop's words for it (messageActions.tsx); the picture goes into Photos.
                .accessibilityLabel("Save image")
                .accessibilityIdentifier("viewer-save")
                ShareLink(item: Image(uiImage: image), preview: SharePreview(current.title, image: Image(uiImage: image))) {
                    IconView(icon: .share, size: 20)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Share")
            } else {
                Color.clear.frame(width: 88, height: 44)
            }
        }
        .foregroundStyle(Theme.textPrimary)
        .padding(.horizontal, 8)
    }

    private func load(_ url: URL) async {
        guard images[url] == nil, !failed.contains(url) else { return }
        // The original, decoded no larger than a zoomed-in screen needs.
        if let image = await ImageStore.shared.load(url, maxPixel: 4096) {
            images[url] = image
        } else {
            failed.insert(url)
        }
    }

    private func save(_ item: GalleryItem) {
        Task {
            let done = await PhotoSaver.save([item.url])
            UINotificationFeedbackGenerator().notificationOccurred(done ? .success : .error)
            withAnimation(Motion.enter) { saved = done ? "Saved to Photos" : "Couldn't save to Photos" }
            try? await Task.sleep(for: .seconds(1.6))
            withAnimation(Motion.exit) { saved = nil }
        }
    }
}

/// Pictures into Photos as they were sent (the file itself, not a re-encoded copy), with the
/// add-only permission the app asks for.
enum PhotoSaver {
    static func save(_ urls: [URL]) async -> Bool {
        let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        guard status == .authorized || status == .limited else { return false }
        var files: [URL] = []
        defer { for file in files { try? FileManager.default.removeItem(at: file) } }
        for url in urls {
            guard let (downloaded, response) = try? await URLSession.shared.download(from: url),
                  (response as? HTTPURLResponse)?.statusCode ?? 200 == 200 else { return false }
            let ext = url.pathExtension.isEmpty ? "jpg" : url.pathExtension
            let file = FileManager.default.temporaryDirectory.appending(path: "save-\(UUID().uuidString).\(ext)")
            guard (try? FileManager.default.moveItem(at: downloaded, to: file)) != nil else { return false }
            files.append(file)
        }
        do {
            try await PHPhotoLibrary.shared().performChanges {
                for file in files {
                    PHAssetCreationRequest.forAsset().addResource(with: .photo, fileURL: file, options: nil)
                }
            }
            return true
        } catch {
            return false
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
