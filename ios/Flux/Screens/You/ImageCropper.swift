import FluxChat
import SwiftUI
import UIKit

/// The shapes a picture is cropped to, as the desktop's cropper has them (ImageCropModal.tsx).
struct CropShape {
    let title: String
    /// The frame's width over its height.
    let aspect: CGFloat
    let output: CGSize
    let round: Bool
    let fit: CropGeometry.Fit

    static let avatar = CropShape(title: "Crop avatar", aspect: 1, output: CGSize(width: 256, height: 256), round: true, fit: .contain)
    static let banner = CropShape(title: "Crop header", aspect: 3, output: CGSize(width: 900, height: 300), round: false, fit: .cover)

    /// The cropped picture as the server takes it: a data URL, PNG for a round avatar (outside
    /// the circle left clear), JPEG for a header.
    func encode(_ image: UIImage) -> String? {
        if round {
            return image.pngData().map { "data:image/png;base64,\($0.base64EncodedString())" }
        }
        return image.jpegData(compressionQuality: 0.85).map { "data:image/jpeg;base64,\($0.base64EncodedString())" }
    }
}

/// Pan with a finger and pinch (or the slider) to frame a picture, then Save keeps what the frame
/// holds. A round frame shows the circle the avatar will be.
struct ImageCropper: View {
    let image: UIImage
    let shape: CropShape
    let done: (UIImage?) -> Void
    @State private var geometry: CropGeometry?
    @State private var panStart: CGPoint?
    @State private var pinchStart: CGFloat?

    var body: some View {
        VStack(spacing: 0) {
            FormHeader(title: shape.title, back: nil) {
                Button("Cancel") { done(nil) }
                    .font(Inter.font(14, .medium))
                    .foregroundStyle(Theme.textSecondary)
                    .frame(minHeight: 44)
                    .padding(.horizontal, 8)
                    .accessibilityIdentifier("crop-cancel")
            }
            GeometryReader { proxy in
                let width = min(proxy.size.width - 32, shape.round ? 320 : 600)
                let frame = CGSize(width: width, height: width / shape.aspect)
                VStack(spacing: 24) {
                    Spacer(minLength: 0)
                    canvas(frame)
                    slider
                        .padding(.horizontal, 24)
                    Spacer(minLength: 0)
                }
                .frame(maxWidth: .infinity)
                .onAppear { start(frame) }
                .onChange(of: proxy.size) { start(frame) }
            }
            Button("Save") { done(render()) }
                .buttonStyle(FluxButtonStyle(variant: .primary, height: 44))
                .padding(.horizontal, 16)
                .padding(.bottom, 12)
                .accessibilityIdentifier("crop-save")
        }
        .background(Theme.bgPrimary.ignoresSafeArea())
    }

    private func start(_ frame: CGSize) {
        guard geometry?.frame != frame else { return }
        geometry = CropGeometry(frame: frame, image: CGSize(width: image.size.width * image.scale, height: image.size.height * image.scale),
                                fit: shape.fit)
    }

    private func canvas(_ frame: CGSize) -> some View {
        ZStack(alignment: .topLeading) {
            Theme.bgInput
            if let geometry {
                let rect = geometry.drawRect(in: frame)
                Image(uiImage: image)
                    .resizable()
                    .frame(width: rect.width, height: rect.height)
                    .offset(x: rect.minX, y: rect.minY)
            }
        }
        .frame(width: frame.width, height: frame.height)
        .clipShape(RoundedRectangle(cornerRadius: shape.round ? frame.width / 2 : Theme.radiusSmall))
        .overlay {
            if shape.round {
                Circle().strokeBorder(Theme.textPrimary.opacity(0.5), lineWidth: 1)
            } else {
                RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.textPrimary.opacity(0.5), lineWidth: 1)
            }
        }
        .contentShape(Rectangle())
        .gesture(
            DragGesture(minimumDistance: 0)
                .onChanged { value in
                    if panStart == nil { panStart = geometry?.offset }
                    if let panStart { geometry?.pan(by: value.translation, from: panStart) }
                }
                .onEnded { _ in panStart = nil }
                .simultaneously(with: MagnifyGesture()
                    .onChanged { value in
                        if pinchStart == nil { pinchStart = geometry?.scale }
                        if let pinchStart { geometry?.zoom(to: pinchStart * value.magnification, around: value.startLocation) }
                    }
                    .onEnded { _ in pinchStart = nil })
        )
        .accessibilityElement()
        .accessibilityLabel("The image, framed")
        .accessibilityHint("Drag to move the image. Pinch or use the slider to zoom.")
        .accessibilityIdentifier("crop-frame")
    }

    private var slider: some View {
        HStack(spacing: 12) {
            IconView(icon: .photo, size: 14).foregroundStyle(Theme.textMuted)
            Slider(value: Binding(get: { geometry?.zoom ?? 0 }, set: { geometry?.setZoom($0) }), in: 0...1)
                .tint(Theme.accent)
                .accessibilityLabel("Zoom")
                .accessibilityIdentifier("crop-zoom")
            IconView(icon: .photo, size: 22).foregroundStyle(Theme.textMuted)
        }
    }

    /// What the frame holds, at the shape's output size.
    private func render() -> UIImage? {
        guard let geometry else { return nil }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = !shape.round
        return UIGraphicsImageRenderer(size: shape.output, format: format).image { context in
            let bounds = CGRect(origin: .zero, size: shape.output)
            if shape.round {
                UIBezierPath(ovalIn: bounds).addClip()
            }
            // Where a zoomed-out picture leaves room: the field's ground, as the desktop fills it.
            UIColor(Theme.bgInput).setFill()
            context.fill(bounds)
            image.draw(in: geometry.drawRect(in: shape.output))
        }
    }
}

/// A picture from the library, oriented and no larger than the cropper needs.
enum PickedImage {
    static func load(_ data: Data) -> UIImage? {
        ImageStore.decode(data, maxPixel: 2400)
    }

    /// GIFs skip the cropper, so their animation survives (as on the desktop).
    static func isGIF(_ data: Data) -> Bool {
        data.starts(with: Array("GIF87a".utf8)) || data.starts(with: Array("GIF89a".utf8))
    }
}
