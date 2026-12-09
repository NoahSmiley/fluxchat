import ImageIO
import Intents
import UIKit
import XCTest

/// What the extension hands the system and what it fetches with nobody looking (review P2, P3):
/// the message the system keeps has no text, and pictures come only from the Flux server's own
/// address and path, capped, and are decoded small. No server needed.
final class NotificationPrivacyTests: XCTestCase {
    private let server = URL(string: "https://flux.athion.me")!

    func testTheSystemIsToldWhoAndWhereNeverWhat() {
        let sender = INPerson(personHandle: INPersonHandle(value: "maya", type: .unknown), nameComponents: nil, displayName: "maya",
                              image: nil, contactIdentifier: nil, customIdentifier: "maya")
        let dm = Fill.intent(from: sender, in: "dm-1", named: nil)
        XCTAssertNil(dm.content, "a DM's text, opened on the phone, isn't donated")
        XCTAssertEqual(dm.sender?.displayName, "maya")
        XCTAssertEqual(dm.conversationIdentifier, "dm-1")
        let channel = Fill.intent(from: sender, in: "c-1", named: "general")
        XCTAssertNil(channel.content)
        XCTAssertEqual(channel.speakableGroupName?.spokenPhrase, "general")
    }

    func testPicturesComeOnlyFromTheFluxServersProfileImages() {
        let ok = URL(string: "https://flux.athion.me/api/profile-images/abc123.png")!
        XCTAssertTrue(Avatars.allowed(ok, server: server))
        XCTAssertTrue(Avatars.allowed(URL(string: "https://FLUX.athion.me:443/api/profile-images/abc.webp")!, server: server))
        for url in [
            "https://evil.example/api/profile-images/abc.png",
            "http://flux.athion.me/api/profile-images/abc.png",
            "https://flux.athion.me:8443/api/profile-images/abc.png",
            "https://flux.athion.me/api/uploads/abc.png",
            "https://flux.athion.me/api/profile-images/",
            "https://flux.athion.me/api/profile-images/../uploads/abc.png",
            "https://user:pass@flux.athion.me/api/profile-images/abc.png",
            "https://flux.athion.me.evil.example/api/profile-images/abc.png",
            "file:///api/profile-images/abc.png",
        ] {
            XCTAssertFalse(Avatars.allowed(URL(string: url)!, server: server), url)
        }
        // The dev stack's address, port and all.
        let dev = URL(string: "http://127.0.0.1:5250")!
        XCTAssertTrue(Avatars.allowed(URL(string: "http://127.0.0.1:5250/api/profile-images/a.png")!, server: dev))
        XCTAssertFalse(Avatars.allowed(URL(string: "http://127.0.0.1:5251/api/profile-images/a.png")!, server: dev))
    }

    func testAPictureElsewhereIsntFetched() async {
        let fetched = await Avatars.picture("https://evil.example/api/profile-images/abc.png", server: server)
        XCTAssertNil(fetched)
        let none = await Avatars.picture(nil, server: server)
        XCTAssertNil(none)
    }

    func testAPictureIsDecodedSmallAndOnlyAsTheServersTypes() throws {
        let side = 2000.0
        let big = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: {
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            return format
        }()).image { context in
            UIColor.systemTeal.setFill()
            context.fill(CGRect(x: 0, y: 0, width: side, height: side))
        }
        let png = try XCTUnwrap(big.pngData())
        let small = try XCTUnwrap(Avatars.thumbnail(png).flatMap(UIImage.init(data:)))
        XCTAssertLessThanOrEqual(max(small.size.width * small.scale, small.size.height * small.scale), CGFloat(Avatars.maxPixels))
        // Not a type the server takes (a TIFF), or not a picture at all: nothing.
        let tiff = NSMutableData()
        if let destination = CGImageDestinationCreateWithData(tiff, "public.tiff" as CFString, 1, nil), let cg = big.cgImage {
            CGImageDestinationAddImage(destination, cg, nil)
            CGImageDestinationFinalize(destination)
        }
        XCTAssertNil(Avatars.thumbnail(tiff as Data))
        XCTAssertNil(Avatars.thumbnail(Data("not a picture".utf8)))
    }
}
