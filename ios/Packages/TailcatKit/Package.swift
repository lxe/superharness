// swift-tools-version: 6.0
// Pure-Swift native Tailcat v0.8.0 client (WireGuard + DERP + Disco + userspace IPv6/TCP).
// Zero Go runtime, zero gVisor netstack, zero xcframework dependencies.

import PackageDescription

let package = Package(
    name: "TailcatKit",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [
        .library(name: "TailcatKit", targets: ["TailcatKit"]),
    ],
    targets: [
        .target(
            name: "TailcatKit",
            dependencies: []
        ),
        .testTarget(
            name: "TailcatKitTests",
            dependencies: ["TailcatKit"]
        ),
    ],
    swiftLanguageModes: [.v6]
)
