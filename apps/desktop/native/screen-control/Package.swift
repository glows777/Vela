// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "vela-screen-control",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .executable(name: "vela-screen-control", targets: ["vela-screen-control"]),
        .library(name: "ScreenControlCore", targets: ["ScreenControlCore"]),
    ],
    targets: [
        .target(
            name: "CScreenControlVersion",
            path: "Sources/CScreenControlVersion",
            publicHeadersPath: "include"
        ),
        .target(
            name: "ScreenControlCore",
            dependencies: ["CScreenControlVersion"],
            path: "Sources/ScreenControlCore",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("Carbon"),
                .linkedFramework("CoreGraphics"),
                .linkedFramework("Foundation"),
                .linkedFramework("IOKit"),
                .linkedFramework("ImageIO"),
                .linkedFramework("UniformTypeIdentifiers"),
            ]
        ),
        .executableTarget(
            name: "vela-screen-control",
            dependencies: ["ScreenControlCore"],
            path: "Sources/vela-screen-control"
        ),
        .testTarget(
            name: "ScreenControlTests",
            dependencies: ["ScreenControlCore"],
            path: "Tests/ScreenControlTests"
        ),
    ]
)
