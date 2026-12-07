// swift-tools-version: 6.0
// The parts of the iPhone app that need no screen: the server's protocol (FluxProtocol) and the
// chat state built on it (FluxChat). Their tests run on the Mac with `swift test`.
import PackageDescription

let package = Package(
    name: "FluxKit",
    platforms: [.iOS(.v18), .macOS(.v15)],
    products: [
        .library(name: "FluxProtocol", targets: ["FluxProtocol"]),
        .library(name: "FluxChat", targets: ["FluxChat"]),
    ],
    targets: [
        .target(name: "FluxProtocol"),
        .target(name: "FluxChat", dependencies: ["FluxProtocol"]),
        .testTarget(
            name: "FluxKitTests",
            dependencies: ["FluxProtocol", "FluxChat"],
            resources: [.copy("Fixtures")]
        ),
    ]
)
