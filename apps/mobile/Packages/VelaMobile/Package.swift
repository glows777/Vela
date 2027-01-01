// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "VelaMobile",
    defaultLocalization: "en",
    platforms: [
        .iOS(.v26),
        .macOS(.v15),
    ],
    products: [
        .library(
            name: "VelaProtocol",
            targets: ["VelaProtocol"]
        ),
        .library(
            name: "VelaUI",
            targets: ["VelaUI"]
        ),
        .library(
            name: "VelaTestSupport",
            targets: ["VelaTestSupport"]
        ),
    ],
    dependencies: [
        // Pin < 1.19.0 so SwiftTerm stays plugin-free (1.19+ added SwiftTermBuildInfoPlugin which blocks headless xcodebuild).
        .package(url: "https://github.com/migueldeicaza/SwiftTerm.git", "1.18.0"..<"1.19.0"),
        // Pin patched Textual fork (MIT) fixing LazyVStack multi-pass sizing overlaps,
        // cache key invalidation, attachment cancellation, and selection layout faults.
        .package(url: "https://github.com/glows777/textual.git", exact: "0.5.1-vela.2"),
        // BSD-licensed native WebRTC.xcframework for hardware-decoded iOS Remote Screen Control (0 WKWebView).
        .package(url: "https://github.com/stasel/WebRTC", from: "153.0.0"),
    ],
    targets: [
        .target(
            name: "VelaProtocol",
            swiftSettings: [
                .swiftLanguageMode(.v6)
            ]
        ),
        .target(
            name: "VelaUI",
            dependencies: [
                "VelaProtocol",
                .product(name: "SwiftTerm", package: "SwiftTerm", condition: .when(platforms: [.iOS])),
                .product(name: "Textual", package: "textual", condition: .when(platforms: [.iOS])),
                .product(name: "WebRTC", package: "WebRTC", condition: .when(platforms: [.iOS])),
            ],
            resources: [
                .process("Resources"),
            ],
            swiftSettings: [
                .swiftLanguageMode(.v6)
            ]
        ),
        .target(
            name: "VelaTestSupport",
            path: "TestSupport",
            swiftSettings: [
                .swiftLanguageMode(.v6)
            ]
        ),
        .testTarget(
            name: "VelaMobileTests",
            dependencies: ["VelaProtocol", "VelaUI", "VelaTestSupport"],
            swiftSettings: [
                .swiftLanguageMode(.v6)
            ]
        ),
    ]
)
