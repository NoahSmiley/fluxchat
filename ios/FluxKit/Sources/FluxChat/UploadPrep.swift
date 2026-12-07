import AVFoundation
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Pictures made ready to send: readable everywhere and without where they were taken. HEIC
/// becomes JPEG (Windows can't show HEIC); JPEG and PNG keep their pixels and lose only the
/// location; GIFs go as they are, since they move.
public enum UploadPrep {
    public struct Picture: Equatable, Sendable {
        public let data: Data
        public let filename: String
        public let contentType: String
    }

    public struct Unreadable: Error {}

    public static func picture(_ data: Data, type hint: UTType? = nil) throws -> Picture {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetCount(source) > 0 else { throw Unreadable() }
        let type = (CGImageSourceGetType(source) as String?).flatMap { UTType($0) } ?? hint
        if type?.conforms(to: .gif) == true {
            return Picture(data: data, filename: "photo.gif", contentType: "image/gif")
        }
        let keep: UTType = type?.conforms(to: .png) == true ? .png : .jpeg
        let out = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(out, keep.identifier as CFString, 1, nil) else {
            throw Unreadable()
        }
        if type == .jpeg {
            // The JPEG's image data is copied as it is; only the metadata changes. (Copying a PNG
            // this way keeps its place: a PNG is re-encoded below, which loses nothing.)
            let options: [CFString: Any] = [kCGImageMetadataShouldExcludeGPS: true]
            var error: Unmanaged<CFError>?
            guard CGImageDestinationCopyImageSource(destination, source, options as CFDictionary, &error) else {
                throw Unreadable()
            }
        } else {
            // A null value removes the property from what is written.
            let properties: [CFString: Any] = [
                kCGImagePropertyGPSDictionary: kCFNull as Any,
                kCGImageDestinationLossyCompressionQuality: 0.85,
            ]
            CGImageDestinationAddImageFromSource(destination, source, 0, properties as CFDictionary)
            guard CGImageDestinationFinalize(destination) else { throw Unreadable() }
        }
        let png = keep == .png
        return Picture(data: out as Data, filename: png ? "photo.png" : "photo.jpg", contentType: png ? "image/png" : "image/jpeg")
    }

    /// A video as H.264 MP4 at up to 1080p, which every app plays (HEVC doesn't play everywhere),
    /// without where it was filmed or the camera's details.
    public static func video(_ source: URL, to destination: URL) async throws {
        guard let export = AVAssetExportSession(asset: AVURLAsset(url: source), presetName: AVAssetExportPreset1920x1080) else {
            throw Unreadable()
        }
        export.metadataItemFilter = .forSharing()
        export.shouldOptimizeForNetworkUse = true
        try await export.export(to: destination, as: .mp4)
    }
}
