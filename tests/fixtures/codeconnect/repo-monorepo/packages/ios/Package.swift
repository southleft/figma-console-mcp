// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "AcmeUI",
    platforms: [.iOS(.v16)],
    products: [.library(name: "AcmeUI", targets: ["AcmeUI"])],
    targets: [.target(name: "AcmeUI", path: "Sources")]
)
