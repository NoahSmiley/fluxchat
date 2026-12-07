// Draws the app icon: the desktop's Flux mark on its #111111 ground (src-tauri/icons/flux-icon.svg),
// full bleed, since iOS rounds the corners itself.
//
//   swift ios/scripts/app-icon.swift ios/Flux/Resources/Assets.xcassets/AppIcon.appiconset/icon-1024.png
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let size = 1024
let space = CGColorSpace(name: CGColorSpace.sRGB)!
guard let context = CGContext(
    data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0, space: space,
    bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
) else { fatalError("no bitmap context") }

context.setFillColor(CGColor(srgbRed: 0x11 / 255, green: 0x11 / 255, blue: 0x11 / 255, alpha: 1))
context.fill(CGRect(x: 0, y: 0, width: size, height: size))

// The SVG's coordinates: y down, the mark centred and scaled by 7.5.
context.translateBy(x: 0, y: CGFloat(size))
context.scaleBy(x: 1, y: -1)
context.translateBy(x: 512, y: 512)
context.scaleBy(x: 7.5, y: 7.5)

let white = CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1)
context.setFillColor(white)
context.setStrokeColor(white)

let ring = CGMutablePath()
ring.addEllipse(in: CGRect(x: -24, y: -24, width: 48, height: 48))
ring.addEllipse(in: CGRect(x: -14, y: -14, width: 28, height: 28))
context.addPath(ring)
context.fillPath(using: .evenOdd)

func arrow(from start: CGPoint, to end: CGPoint, head: [CGPoint]) {
    context.setLineWidth(3.5)
    context.setLineCap(.round)
    context.move(to: start)
    context.addLine(to: end)
    context.strokePath()
    context.move(to: head[0])
    for point in head.dropFirst() { context.addLine(to: point) }
    context.closePath()
    context.fillPath()
}

arrow(from: CGPoint(x: 18, y: -18), to: CGPoint(x: 30, y: -30), head: [CGPoint(x: 24, y: -32), CGPoint(x: 32, y: -32), CGPoint(x: 32, y: -24)])
arrow(from: CGPoint(x: -18, y: 18), to: CGPoint(x: -30, y: 30), head: [CGPoint(x: -32, y: 24), CGPoint(x: -32, y: 32), CGPoint(x: -24, y: 32)])

let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let image = context.makeImage(),
      let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil)
else { fatalError("can't write \(url.path)") }
CGImageDestinationAddImage(destination, image, nil)
guard CGImageDestinationFinalize(destination) else { fatalError("can't write \(url.path)") }
print("wrote \(url.path)")
