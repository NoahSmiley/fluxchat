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
        .library(name: "FluxDM", targets: ["FluxDM"]),
    ],
    targets: [
        // Argon2id for the password's keys: the reference C, vendored unchanged (Sources/CArgon2/README.md,
        // checked by ios/scripts/vendor-argon2.sh). One lane after another gives the same output as
        // lanes in threads, so no threads.
        .target(
            name: "CArgon2",
            exclude: ["LICENSE", "README.md"],
            cSettings: [.define("ARGON2_NO_THREADS")]
        ),
        .target(name: "FluxProtocol", dependencies: ["CArgon2"]),
        .target(name: "FluxChat", dependencies: ["FluxProtocol"]),
        // crates/flux-e2ee behind crates/flux-e2ee-ffi's C interface, for the phone, the simulator
        // and this Mac.
        .binaryTarget(name: "FluxE2EEFFI", path: "Binaries/FluxE2EEFFI.xcframework"),
        .target(name: "FluxCall", dependencies: ["FluxProtocol", "FluxE2EEFFI"]),
        // Direct messages' end-to-end encryption: src/lib/dm-keys and src/lib/crypto.ts ported rule
        // for rule (docs/E2EE.md, "Direct messages"), on CryptoKit.
        .target(name: "FluxDM", dependencies: ["FluxProtocol", "FluxChat"]),
        .testTarget(
            name: "FluxKitTests",
            dependencies: ["FluxProtocol", "FluxChat", "FluxCall", "FluxDM"],
            resources: [.copy("Fixtures")]
        ),
    ]
)
