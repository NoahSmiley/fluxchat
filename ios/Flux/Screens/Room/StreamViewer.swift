import AVFoundation
import FluxChat
import SwiftUI
import UIKit

/// Someone's stream, full screen: the picture as wide as the phone in portrait and edge to edge in
/// landscape (it turns with the phone, or with the full screen button), pinch to zoom and drag
/// around it (a double tap zooms in and back), picture in picture, and the stream's own audio with
/// its volume. A tap shows and hides the controls. As the desktop's pinned tile, it says Live, whose
/// screen it is, and its size, frame rate and codec; a tap on those says how the stream arrives.
struct StreamViewer: View {
    @ObservedObject var media: RoomMedia
    @ObservedObject var screen: ScreenRoom
    @ObservedObject var pip: StreamPictureInPicture
    let member: String
    @Environment(ChatStore.self) private var chat
    @State private var controls = true
    @State private var details = false
    @State private var scale: CGFloat = 1
    @State private var settledScale: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var settledOffset: CGSize = .zero
    @State private var hideTask: Task<Void, Never>?

    var body: some View {
        GeometryReader { geometry in
            let landscape = geometry.size.width > geometry.size.height
            ZStack {
                #if DEBUG
                Color.clear.onChange(of: geometry.size, initial: true) { _, size in media.viewerSize = size }
                #endif
                Color.black.ignoresSafeArea()
                // The picture takes the whole screen, past the safe areas (centred in it, as wide
                // as it goes); the controls keep to them.
                GeometryReader { screenArea in
                    StreamVideoView(layer: screen.renderer?.layer)
                        .scaleEffect(scale)
                        .offset(offset)
                        .frame(width: screenArea.size.width, height: screenArea.size.height)
                        .clipped()
                        .contentShape(Rectangle())
                        .gesture(zoom(in: screenArea.size).simultaneously(with: pan(in: screenArea.size)))
                        .onTapGesture(count: 2) { toggleZoom() }
                        .onTapGesture { toggleControls() }
                        .accessibilityElement()
                        .accessibilityLabel("\(name)'s screen")
                        .accessibilityValue(phaseLabel)
                        .accessibilityIdentifier("stream-video")
                }
                .ignoresSafeArea()
                notice
                // The controls slide in from the edges they sit on and back out to them; the
                // stream's details drop from the button that shows them.
                VStack(spacing: 0) {
                    if controls {
                        topBar.transition(.edge(.top))
                        if details, let watched = screen.watched {
                            StreamDetails(watched: watched).padding(.top, 8)
                                .transition(.menu(.topTrailing))
                        }
                    }
                    Spacer()
                    if controls {
                        bottomBar(landscape: landscape).transition(.edge(.bottom))
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            }
        }
        .background(Color.black)
        .preferredColorScheme(.dark)
        .statusBarHidden(!controls)
        .persistentSystemOverlays(controls ? .automatic : .hidden)
        .onAppear {
            OrientationLock.allowLandscape(true)
            scheduleHide()
        }
        .onDisappear { OrientationLock.allowLandscape(false) }
        .onChange(of: pip.active) { _, active in
            // Floating, the stream leaves the full screen behind.
            if active { media.viewing = nil }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("stream-viewer")
    }

    private var name: String { chat.displayName(of: member) }

    // MARK: Controls

    private var topBar: some View {
        HStack(spacing: 8) {
            Button { media.closeViewer() } label: {
                IconView(icon: .close, size: 20).frame(width: 44, height: 44)
            }
            .buttonStyle(OverlayButtonStyle())
            .accessibilityLabel("Close")
            .accessibilityIdentifier("stream-close")
            HStack(spacing: 8) {
                LiveBadge()
                Text(name)
                    .type(.md, .semibold)
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(1)
            }
            .padding(.horizontal, 10)
            .frame(height: 36)
            .background(Capsule().fill(Color.black.opacity(0.55)))
            Spacer(minLength: 8)
            if let watched = screen.watched, watched.width > 0 {
                Button { details.toggle() } label: {
                    Text(Self.summary(watched))
                        .type(.xs, .medium)
                        .monospacedDigit()
                        .foregroundStyle(Theme.textSecondary)
                        .padding(.horizontal, 10)
                        .frame(height: 36)
                        .background(Capsule().fill(Color.black.opacity(0.55)))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Stream details")
                .accessibilityValue(Self.summary(watched))
                .accessibilityIdentifier("stream-stats")
            }
            if pip.possible {
                Button { media.float() } label: {
                    IconView(icon: .pictureInPicture, size: 20).frame(width: 44, height: 44)
                }
                .buttonStyle(OverlayButtonStyle())
                .accessibilityLabel("Picture in picture")
                .accessibilityIdentifier("stream-pip")
            }
        }
    }

    private func bottomBar(landscape: Bool) -> some View {
        HStack(spacing: 8) {
            if screen.watched?.hasAudio == true {
                let muted = screen.streamVolume == 0
                Button { screen.streamVolume = muted ? 1 : 0 } label: {
                    IconView(icon: muted ? .volumeOff : .voice, size: 20).frame(width: 44, height: 44)
                }
                .buttonStyle(OverlayButtonStyle())
                .accessibilityLabel(muted ? "Unmute stream" : "Mute stream")
                .accessibilityIdentifier("stream-mute")
                Slider(value: Binding(get: { screen.streamVolume.squareRoot() }, set: { screen.streamVolume = $0 * $0 }), in: 0...1)
                    .tint(Theme.accent)
                    .frame(maxWidth: 220)
                    .accessibilityLabel("Volume for \(name)")
                    .accessibilityIdentifier("stream-volume")
            }
            Spacer(minLength: 8)
            Button {
                OrientationLock.turn(to: landscape ? .portrait : .landscapeRight)
            } label: {
                IconView(icon: landscape ? .exitFullScreen : .fullScreen, size: 20).frame(width: 44, height: 44)
            }
            .buttonStyle(OverlayButtonStyle())
            .accessibilityLabel(landscape ? "Exit full screen" : "Full screen")
            .accessibilityIdentifier("stream-fullscreen")
        }
    }

    /// What the stream is doing, when it isn't simply playing.
    @ViewBuilder private var notice: some View {
        if let text = noticeText {
            VStack(spacing: 10) {
                if screen.watched?.phase == .starting { ProgressView().tint(Theme.textMuted) }
                Text(text)
                    .type(.md)
                    .foregroundStyle(Theme.textSecondary)
                    .multilineTextAlignment(.center)
            }
            .padding(24)
            .allowsHitTesting(false)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("stream-notice")
            // Rises into the middle as the stream waits or ends, and sinks away as it plays.
            .transition(.modal)
        }
    }

    private var noticeText: String? {
        // The desktop's pop-out says these (PopoutScreenShareView.tsx); a stream that doesn't
        // decrypt, as its call security panel says it of audio (CallSecurity.tsx).
        switch screen.watched?.phase {
        case .starting?: "Waiting for a screen share"
        case .unreadable?: "\(name): screen can't be decrypted right now."
        case .ended?, nil: "Screen share ended"
        case .playing?: nil
        }
    }

    private var phaseLabel: String {
        noticeText ?? "Playing"
    }

    /// "1920×1080 · 60 fps · H.264", as the desktop's tile says it (useVideoStats.ts).
    static func summary(_ watched: WatchedStream) -> String {
        ["\(watched.width)×\(watched.height)", "\(watched.fps) fps", watched.codec].compactMap { $0 }.joined(separator: " · ")
    }

    private func toggleControls() {
        // The bars slide on their own transitions (and the status bar goes with them).
        withAnimation(controls ? Motion.exit : Motion.enter) { controls.toggle() }
        if controls { scheduleHide() }
    }

    /// The controls step aside after a few seconds of nothing.
    private func scheduleHide() {
        hideTask?.cancel()
        hideTask = Task {
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled, !details else { return }
            withAnimation(Motion.exit) { controls = false }
        }
    }

    // MARK: Zoom

    private func zoom(in size: CGSize) -> some Gesture {
        MagnifyGesture()
            .onChanged { value in
                scale = min(max(settledScale * value.magnification, 1), 5)
                offset = clamped(offset, scale: scale, in: size)
            }
            .onEnded { _ in
                settledScale = scale
                if scale <= 1.01 { reset() }
                settledOffset = offset
            }
    }

    private func pan(in size: CGSize) -> some Gesture {
        DragGesture(minimumDistance: 10)
            .onChanged { value in
                guard scale > 1 else { return }
                offset = clamped(CGSize(width: settledOffset.width + value.translation.width,
                                        height: settledOffset.height + value.translation.height), scale: scale, in: size)
            }
            .onEnded { _ in settledOffset = offset }
    }

    private func toggleZoom() {
        withAnimation(Motion.move) {
            if scale > 1 {
                reset()
            } else {
                scale = 2.5
                settledScale = 2.5
            }
        }
    }

    private func reset() {
        scale = 1
        settledScale = 1
        offset = .zero
        settledOffset = .zero
    }

    /// Never past the picture's edges.
    private func clamped(_ offset: CGSize, scale: CGFloat, in size: CGSize) -> CGSize {
        let limitX = size.width * (scale - 1) / 2
        let limitY = size.height * (scale - 1) / 2
        return CGSize(width: min(max(offset.width, -limitX), limitX), height: min(max(offset.height, -limitY), limitY))
    }
}

/// How the stream arrives, one line each, as the desktop's stats tooltip (videoStatsDetail).
private struct StreamDetails: View {
    let watched: WatchedStream

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(lines, id: \.self) { line in
                Text(line).type(.sm).foregroundStyle(Theme.textSecondary)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLarge).fill(Color.black.opacity(0.7)))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("stream-details")
    }

    private var lines: [String] {
        var out: [String] = []
        if let receive = watched.receiveMs { out.append("\(receive) ms in the jitter buffer and decoder") }
        let network = [watched.jitterMs.map { "Network jitter \($0) ms" },
                       watched.lostPercent.map { String(format: $0 < 1 ? "%.2f%% of packets lost" : "%.1f%% of packets lost", $0) }].compactMap { $0 }
        if !network.isEmpty { out.append(network.joined(separator: ", ")) }
        if let dropped = watched.framesDropped { out.append("\(dropped) frames dropped") }
        if let freezes = watched.freezes {
            out.append(freezes == 0 ? "No freezes" : "\(freezes) \(freezes == 1 ? "freeze" : "freezes"), \(String(format: "%.1f", watched.freezeSeconds ?? 0)) s in all")
        }
        return out.isEmpty ? ["Measuring the first second."] : out
    }
}

/// A round control over the picture: a dark disc, the icon light.
struct OverlayButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(Theme.textPrimary)
            .background(Circle().fill(Color.black.opacity(configuration.isPressed ? 0.75 : 0.55)))
            .contentShape(Circle())
    }
}

/// The stream's display layer in the view hierarchy (the same layer picture in picture floats). One
/// layer shows in one place: the call's stage hands it to the full screen viewer over it while that
/// is open (passing nil), and takes it back after.
struct StreamVideoView: UIViewRepresentable {
    let layer: AVSampleBufferDisplayLayer?

    func makeUIView(context: Context) -> LayerHost {
        let view = LayerHost()
        view.backgroundColor = .black
        view.host(layer)
        return view
    }

    func updateUIView(_ view: LayerHost, context: Context) {
        view.host(layer)
    }

    final class LayerHost: UIView {
        private weak var hosted: CALayer?

        func host(_ layer: CALayer?) {
            // Only what is still ours goes: another view may hold the layer by now.
            if let hosted, hosted !== layer, hosted.superlayer === self.layer { hosted.removeFromSuperlayer() }
            hosted = layer
            guard let layer, layer.superlayer !== self.layer else { return }
            self.layer.addSublayer(layer)
            setNeedsLayout()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            if let hosted, hosted.superlayer === layer { hosted.frame = bounds }
            CATransaction.commit()
        }
    }
}
