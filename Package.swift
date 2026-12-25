// swift-tools-version: 6.2
// It is at the root because SwiftPM looks for a package nowhere else.
import PackageDescription

let settings: [SwiftSetting] = [
    .enableUpcomingFeature("NonisolatedNonsendingByDefault"),
    .enableUpcomingFeature("ExistentialAny"),
    .treatAllWarnings(as: .error),
]

let package = Package(
    name: "foundation",
    platforms: [.macOS(.v15), .iOS(.v18), .watchOS(.v11)],
    products: [.library(name: "Boundary", targets: ["Boundary"])],
    targets: [
        .target(name: "Boundary", path: "swift/Sources/Boundary", swiftSettings: settings),
        .executableTarget(
            name: "Folders", dependencies: ["Boundary"], path: "swift/Examples/Folders", swiftSettings: settings),
        .executableTarget(
            name: "Helper", dependencies: ["Boundary"], path: "swift/Tests/Helper", swiftSettings: settings),
        .testTarget(
            name: "BoundaryTests", dependencies: ["Boundary", "Helper"], path: "swift/Tests/BoundaryTests",
            swiftSettings: settings),
    ]
)
