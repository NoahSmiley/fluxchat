import CoreGraphics

/// Framing a picture for an avatar or a header, as the desktop's cropper does (ImageCropModal.tsx):
/// the picture is shown at `scale` points a pixel with its top-left corner at `offset` in the
/// frame, panned by a drag and zoomed by a pinch, and what the frame holds is what is kept.
public struct CropGeometry: Equatable, Sendable {
    public enum Fit: Sendable {
        /// The whole picture may show inside the frame, the rest left plain (avatars).
        case contain
        /// The picture always fills the frame (headers).
        case cover
    }

    /// The frame, in points.
    public let frame: CGSize
    /// The picture, in pixels (as it shows: its orientation applied).
    public let image: CGSize
    public let fit: Fit
    public private(set) var scale: CGFloat
    public private(set) var offset: CGPoint

    /// Zoomed in at most this many times past the least zoom.
    public static let range: CGFloat = 5

    /// Zoomed so the picture just covers the frame, centered.
    public init(frame: CGSize, image: CGSize, fit: Fit) {
        self.frame = frame
        self.image = CGSize(width: max(1, image.width), height: max(1, image.height))
        self.fit = fit
        let cover = max(frame.width / self.image.width, frame.height / self.image.height)
        scale = cover
        offset = CGPoint(x: (frame.width - self.image.width * cover) / 2, y: (frame.height - self.image.height * cover) / 2)
    }

    public var minScale: CGFloat {
        let across = frame.width / image.width, down = frame.height / image.height
        return fit == .contain ? min(across, down) : max(across, down)
    }

    public var maxScale: CGFloat { minScale * Self.range }

    /// How far into its range the zoom is, 0 to 1, for a slider.
    public var zoom: CGFloat { (scale - minScale) / (maxScale - minScale) }

    /// Moved by a drag, kept where the frame stays filled (or, zoomed out past it, inside the frame).
    public mutating func pan(by delta: CGSize, from start: CGPoint) {
        offset = clamped(CGPoint(x: start.x + delta.width, y: start.y + delta.height), at: scale)
    }

    /// Zoomed to `newScale` (within the range), keeping the point under `anchor` (in the frame) still.
    public mutating func zoom(to newScale: CGFloat, around anchor: CGPoint? = nil) {
        let target = min(max(newScale, minScale), maxScale)
        let anchor = anchor ?? CGPoint(x: frame.width / 2, y: frame.height / 2)
        let ratio = target / scale
        let moved = CGPoint(x: anchor.x - (anchor.x - offset.x) * ratio, y: anchor.y - (anchor.y - offset.y) * ratio)
        scale = target
        offset = clamped(moved, at: target)
    }

    /// Zoomed to a share of the range, 0 to 1, around the frame's middle.
    public mutating func setZoom(_ share: CGFloat) {
        zoom(to: minScale + (maxScale - minScale) * min(max(share, 0), 1))
    }

    /// What the frame holds, in the picture's pixels (it may reach past the picture when zoomed out).
    public var crop: CGRect {
        CGRect(x: -offset.x / scale, y: -offset.y / scale, width: frame.width / scale, height: frame.height / scale)
    }

    /// Where to draw the whole picture in an output `size` wide and tall, so it holds what the frame does.
    public func drawRect(in size: CGSize) -> CGRect {
        let k = size.width / frame.width
        return CGRect(x: offset.x * k, y: offset.y * k, width: image.width * scale * k, height: image.height * scale * k)
    }

    /// Each side: where the picture is wider than the frame it covers it; where narrower it stays inside.
    private func clamped(_ point: CGPoint, at scale: CGFloat) -> CGPoint {
        func axis(_ value: CGFloat, picture: CGFloat, frame: CGFloat) -> CGFloat {
            let low = min(0, frame - picture), high = max(0, frame - picture)
            return min(max(value, low), high)
        }
        return CGPoint(x: axis(point.x, picture: image.width * scale, frame: frame.width),
                       y: axis(point.y, picture: image.height * scale, frame: frame.height))
    }
}
