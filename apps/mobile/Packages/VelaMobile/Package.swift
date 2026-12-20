// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "VelaMobile",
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
            dependencies: ["VelaProtocol"],
            swiftSettings: [
                .swiftLanguageMode(.v6)
            ]
        ),
        .testTarget(
            name: "VelaMobileTests",
            dependencies: ["VelaProtocol"],
            swiftSettings: [
                .swiftLanguageMode(.v6)
            ]
        ),
    ]
)
