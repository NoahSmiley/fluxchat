import AVFoundation
import UIKit
import XCTest

/// Files for the tests, made here: no sound anywhere (the simulator plays through the Mac).
enum TestMedia {
    static func png() -> Data {
        UIGraphicsImageRenderer(size: CGSize(width: 120, height: 80)).pngData { context in
            UIColor(red: 0.13, green: 0.83, blue: 0.93, alpha: 1).setFill()
            context.fill(CGRect(x: 0, y: 0, width: 120, height: 80))
        }
    }

    static func pdf() -> Data {
        UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 612, height: 792)).pdfData { context in
            context.beginPage()
            ("The plan" as NSString).draw(at: CGPoint(x: 72, y: 72), withAttributes: [.font: UIFont.systemFont(ofSize: 24)])
        }
    }

    /// A second of H.264 picture and no sound.
    static func clip() async throws -> Data {
        let url = FileManager.default.temporaryDirectory.appending(path: "clip-\(UUID().uuidString).mp4")
        defer { try? FileManager.default.removeItem(at: url) }
        let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 320, AVVideoHeightKey: 240,
        ])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: 320, kCVPixelBufferHeightKey as String: 240,
        ])
        writer.add(input)
        XCTAssertTrue(writer.startWriting())
        writer.startSession(atSourceTime: .zero)
        for frame in 0..<30 {
            while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(5)) }
            var buffer: CVPixelBuffer?
            CVPixelBufferPoolCreatePixelBuffer(nil, try XCTUnwrap(adaptor.pixelBufferPool), &buffer)
            let pixels = try XCTUnwrap(buffer)
            CVPixelBufferLockBaseAddress(pixels, [])
            memset(try XCTUnwrap(CVPixelBufferGetBaseAddress(pixels)), Int32(40 + frame * 6),
                   CVPixelBufferGetHeight(pixels) * CVPixelBufferGetBytesPerRow(pixels))
            CVPixelBufferUnlockBaseAddress(pixels, [])
            adaptor.append(pixels, withPresentationTime: CMTime(value: CMTimeValue(frame), timescale: 30))
        }
        input.markAsFinished()
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            let once = OnceFlag()
            writer.finishWriting { if once.first() { done.resume() } }
        }
        return try Data(contentsOf: url)
    }
}

/// True the first time it's asked: resuming from AVAssetWriter's completion through the bridged
/// `await finishWriting()` crashed a test run; this resumes once, however it comes.
final class OnceFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var fired = false

    func first() -> Bool {
        lock.withLock {
            defer { fired = true }
            return !fired
        }
    }
}
