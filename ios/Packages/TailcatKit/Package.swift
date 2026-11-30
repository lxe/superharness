// swift-tools-version: 6.0
// Copyright (c) Tailscale Inc & contributors
// SPDX-License-Identifier: BSD-3-Clause

import PackageDescription

let package = Package(
    name: "TailcatKit",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [
        .library(name: "TailcatKit", targets: ["TailcatKit"]),
    ],
    targets: [
        // Built via `ios/scripts/build-tailcat-xcframework.sh` from tailscale/tailcat v0.8.0.
        .binaryTarget(name: "CTailcat", path: "CTailcat.xcframework"),
        .target(
            name: "TailcatKit",
            dependencies: ["CTailcat"],
            linkerSettings: [
                .linkedFramework("CoreFoundation"),
                .linkedFramework("Security"),
                .linkedLibrary("resolv"),
            ]
        ),
    ],
    swiftLanguageModes: [.v6]
)
