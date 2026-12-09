// swift-tools-version: 6.0
// The parts of the iPhone app that need no screen: the server's protocol (FluxProtocol), the
// chat state built on it (FluxChat) and the calls' end-to-end encryption (FluxCall, over the
// desktop's protocol core in Rust: ios/scripts/build-e2ee.sh builds Binaries/ first). Their tests
// run on the Mac with `swift test`.
import PackageDescription

let package = Package(
    name: "FluxKit",
    platforms: [.iOS(.v18), .macOS(.v15)],
    products: [
        .library(name: "FluxProtocol", targets: ["FluxProtocol"]),
        .library(name: "FluxChat", targets: ["FluxChat"]),
        .library(name: "FluxCall", targets: ["FluxCall"]),
    ],
    targets: [
        .target(name: "FluxProtocol"),
        .target(name: "FluxChat", dependencies: ["FluxProtocol"]),
        // crates/flux-e2ee behind crates/flux-e2ee-ffi's C interface, for the phone, the simulator
        // and this Mac.
        .binaryTarget(name: "FluxE2EEFFI", path: "Binaries/FluxE2EEFFI.xcframework"),
        .target(name: "FluxCall", dependencies: ["FluxProtocol", "FluxE2EEFFI"]),
        .testTarget(
            name: "FluxKitTests",
            dependencies: ["FluxProtocol", "FluxChat", "FluxCall"],
            resources: [.copy("Fixtures")]
        ),
    ]
)
