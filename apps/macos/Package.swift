// swift-tools-version:5.9
import PackageDescription

let package = Package(
  name: "CopilotRemote",
  platforms: [.macOS(.v13)],
  targets: [
    .executableTarget(name: "CopilotRemote", path: "Sources/CopilotRemote")
  ]
)
