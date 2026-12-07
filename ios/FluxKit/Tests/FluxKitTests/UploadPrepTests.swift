import AVFoundation
import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import FluxChat

/// Pictures leave the phone readable everywhere and without where they were taken.
@Suite struct UploadPrepTests {
    /// A 64 x 48 picture in `type`, tagged with a place, as a phone's camera tags it.
    static func photo(_ type: UTType, located: Bool = true) throws -> Data {
        let context = try #require(CGContext(data: nil, width: 64, height: 48, bitsPerComponent: 8, bytesPerRow: 0,
                                             space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                             bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.setFillColor(CGColor(red: 0.13, green: 0.83, blue: 0.93, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: 64, height: 48))
        let image = try #require(context.makeImage())
        let out = NSMutableData()
        let destination = try #require(CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil))
        var properties: [CFString: Any] = [kCGImagePropertyOrientation: 1]
        if located {
            properties[kCGImagePropertyGPSDictionary] = [
                kCGImagePropertyGPSLatitude: 47.6062, kCGImagePropertyGPSLatitudeRef: "N",
                kCGImagePropertyGPSLongitude: 122.3321, kCGImagePropertyGPSLongitudeRef: "W",
            ] as [CFString: Any]
        }
        CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        #expect(CGImageDestinationFinalize(destination))
        return out as Data
    }

    static func properties(_ data: Data) throws -> (type: String, gps: Bool, width: Int) {
        let source = try #require(CGImageSourceCreateWithData(data as CFData, nil))
        let properties = try #require(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
        return (CGImageSourceGetType(source) as String? ?? "", properties[kCGImagePropertyGPSDictionary] != nil,
                properties[kCGImagePropertyPixelWidth] as? Int ?? 0)
    }

    @Test func theFixtureReallyCarriesAPlace() throws {
        #expect(try Self.properties(Self.photo(.jpeg)).gps)
        #expect(try Self.properties(Self.photo(.heic)).gps)
    }

    @Test func heicBecomesJPEGWithoutItsPlace() throws {
        let picture = try UploadPrep.picture(Self.photo(.heic))
        #expect(picture.contentType == "image/jpeg" && picture.filename == "photo.jpg")
        let read = try Self.properties(picture.data)
        #expect(read.type == UTType.jpeg.identifier)
        #expect(!read.gps)
        #expect(read.width == 64)
    }

    @Test func jpegAndPNGKeepTheirFormatAndLoseTheirPlace() throws {
        let jpeg = try UploadPrep.picture(Self.photo(.jpeg))
        #expect(jpeg.contentType == "image/jpeg")
        #expect(try !Self.properties(jpeg.data).gps)
        let png = try UploadPrep.picture(Self.photo(.png))
        #expect(png.contentType == "image/png")
        #expect(try Self.properties(png.data).type == UTType.png.identifier)
        #expect(try !Self.properties(png.data).gps)
    }

    @Test func gifsGoAsTheyAre() throws {
        let gif = try Self.photo(.gif, located: false)
        let picture = try UploadPrep.picture(gif)
        #expect(picture.data == gif && picture.contentType == "image/gif")
    }

    @Test func somethingThatIsntAPictureIsRefused() {
        #expect(throws: UploadPrep.Unreadable.self) { try UploadPrep.picture(Data("not a picture".utf8)) }
    }

    /// A second of HEVC tagged with a place, as an iPhone films it.
    static func hevcClip(at url: URL) async throws {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        let place = AVMutableMetadataItem()
        place.identifier = .quickTimeMetadataLocationISO6709
        place.value = "+47.6062-122.3321/" as NSString
        place.dataType = kCMMetadataDataType_QuickTimeMetadataLocation_ISO6709 as String
        writer.metadata = [place]
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.hevc, AVVideoWidthKey: 320, AVVideoHeightKey: 240,
        ])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: 320, kCVPixelBufferHeightKey as String: 240,
        ])
        writer.add(input)
        #expect(writer.startWriting())
        writer.startSession(atSourceTime: .zero)
        for frame in 0..<30 {
            while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(5)) }
            var buffer: CVPixelBuffer?
            CVPixelBufferPoolCreatePixelBuffer(nil, try #require(adaptor.pixelBufferPool), &buffer)
            let pixels = try #require(buffer)
            CVPixelBufferLockBaseAddress(pixels, [])
            // Rows times their stride: the buffer's data size can run past what is mapped.
            memset(try #require(CVPixelBufferGetBaseAddress(pixels)), Int32(frame * 8),
                   CVPixelBufferGetHeight(pixels) * CVPixelBufferGetBytesPerRow(pixels))
            CVPixelBufferUnlockBaseAddress(pixels, [])
            #expect(adaptor.append(pixels, withPresentationTime: CMTime(value: CMTimeValue(frame), timescale: 30)))
        }
        input.markAsFinished()
        // Not the bridged `await finishWriting()`: under the test runner, resuming from its
        // completion crashed the run (in swift_continuation_resumeImpl). This resumes once,
        // however the completion comes.
        let once = Once()
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            writer.finishWriting { if once.first() { done.resume() } }
        }
        #expect(writer.status == .completed)
    }

    static func describe(_ url: URL) async throws -> (codec: FourCharCode, located: Bool) {
        let asset = AVURLAsset(url: url)
        let track = try #require(try await asset.loadTracks(withMediaType: .video).first)
        let format = try #require(try await track.load(.formatDescriptions).first)
        let metadata = try await asset.load(.metadata)
        let located = metadata.contains { $0.identifier == .quickTimeMetadataLocationISO6709 || $0.commonKey == .commonKeyLocation }
        return (CMFormatDescriptionGetMediaSubType(format), located)
    }

    @Test func videosBecomeH264WithoutWhereTheyWereFilmed() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: "uploadprep-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let source = folder.appending(path: "filmed.mov")
        try await Self.hevcClip(at: source)
        let filmed = try await Self.describe(source)
        #expect(filmed.codec == kCMVideoCodecType_HEVC && filmed.located)

        let sent = folder.appending(path: "sent.mp4")
        try await UploadPrep.video(source, to: sent)
        let prepared = try await Self.describe(sent)
        #expect(prepared.codec == kCMVideoCodecType_H264)
        #expect(!prepared.located)
    }
}

/// True the first time it's asked, then false: for completion handlers that may come twice.
private final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var fired = false

    func first() -> Bool {
        lock.withLock {
            defer { fired = true }
            return !fired
        }
    }
}
