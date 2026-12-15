import Foundation
import ServiceManagement

struct ServiceError: LocalizedError {
  let message: String
  var errorDescription: String? { message }
}

/// Manages the launchd agent, Copilot hooks and VS Code extension, pointing all of them at the runtime inside this app bundle.
enum ServiceManager {
  private static let launchctl = "/bin/launchctl"

  static func plistDictionary() -> [String: Any] {
    [
      "Label": Paths.label,
      "ProgramArguments": [Paths.node.path, "--disable-warning=ExperimentalWarning", "--disable-warning=DEP0040", Paths.mainJS.path],
      "WorkingDirectory": Paths.server.path,
      "EnvironmentVariables": [
        "CTR_HOME": Paths.ctrHome.path,
        "PATH": "\(Paths.node.deletingLastPathComponent().path):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        "NODE_ENV": "production",
      ],
      "RunAtLoad": true,
      "KeepAlive": ["SuccessfulExit": false],
      "ThrottleInterval": 15,
      "ExitTimeOut": 10,
      "ProcessType": "Standard",
      "AssociatedBundleIdentifiers": [Bundle.main.bundleIdentifier ?? "com.copilot-telegram-remote.app"],
      "StandardOutPath": Paths.serviceLog.path,
      "StandardErrorPath": Paths.serviceErrLog.path,
    ]
  }

  /// True when the installed launchd agent and hooks already run this bundle's runtime.
  static func isInstalledFromThisBundle() -> Bool {
    guard let data = try? Data(contentsOf: Paths.plist),
          let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
          let args = plist["ProgramArguments"] as? [String],
          args.first == Paths.node.path, args.last == Paths.mainJS.path
    else { return false }
    guard let hooks = try? String(contentsOf: Paths.hooksFile, encoding: .utf8) else { return false }
    return hooks.contains(jsonEscaped(Paths.node.path)) && hooks.contains(jsonEscaped(Paths.hookJS.path))
  }

  private static func jsonEscaped(_ s: String) -> String {
    let data = try! JSONSerialization.data(withJSONObject: [s])
    return String(String(decoding: data, as: UTF8.self).dropFirst(2).dropLast(2))
  }

  struct LaunchdState {
    let loaded: Bool
    let running: Bool
    let pid: Int?
    let lastExit: String?
  }

  static func state() async -> LaunchdState {
    let r = await Shell.run(launchctl, ["print", Paths.serviceTarget])
    guard r.ok else { return LaunchdState(loaded: false, running: false, pid: nil, lastExit: nil) }
    func field(_ name: String) -> String? {
      guard let range = r.out.range(of: #"\n\s*\#(name) = ([^\n]+)"#, options: .regularExpression) else { return nil }
      return r.out[range].components(separatedBy: " = ").last?.trimmingCharacters(in: .whitespaces)
    }
    let st = field("state")
    return LaunchdState(loaded: true, running: st == "running", pid: field("pid").flatMap(Int.init), lastExit: field("last exit code"))
  }

  /// A downloaded app has every file quarantined. Approving the app in Gatekeeper covers only the app itself, so the
  /// bundled node (run by launchd and for hook installation) would be killed. Clear the flag on our own bundle and
  /// confirm the runtime starts.
  static func clearQuarantine() async -> Bool {
    _ = await Shell.run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", Paths.bundle.path])
    return await Shell.run(Paths.node.path, ["-v"]).ok
  }

  static func writePlist() throws {
    let fm = FileManager.default
    try fm.createDirectory(at: Paths.plist.deletingLastPathComponent(), withIntermediateDirectories: true)
    for dir in [Paths.logsDir, Paths.dataDir] { try fm.createDirectory(at: dir, withIntermediateDirectories: true) }
    let data = try PropertyListSerialization.data(fromPropertyList: plistDictionary(), format: .xml, options: 0)
    try data.write(to: Paths.plist, options: .atomic)
  }

  static func installHooks() async throws {
    let r = await Shell.run(Paths.node.path, [Paths.cliJS.path, "install-hooks", "--node", Paths.node.path, "--hook", Paths.hookJS.path],
                            env: ["CTR_HOME": Paths.ctrHome.path])
    guard r.ok else { throw ServiceError(message: "Installing Copilot hooks failed: \(r.err.isEmpty ? r.out : r.err)") }
  }

  static func uninstallHooks() async {
    _ = await Shell.run(Paths.node.path, [Paths.cliJS.path, "uninstall-hooks"], env: ["CTR_HOME": Paths.ctrHome.path])
  }

  /// Unloads the agent. `persistent` also disables it so it does not come back at the next login.
  static func stop(persistent: Bool) async {
    _ = await Shell.run(launchctl, ["bootout", Paths.serviceTarget])
    if persistent { _ = await Shell.run(launchctl, ["disable", Paths.serviceTarget]) }
    for _ in 0..<20 where await state().loaded {
      try? await Task.sleep(nanoseconds: 250_000_000)
    }
  }

  /// (Re)writes the plist for this bundle, loads the agent and waits until the HTTP server answers.
  static func start(port: Int) async throws {
    try writePlist()
    await stop(persistent: false)
    _ = await Shell.run(launchctl, ["enable", Paths.serviceTarget])
    var last = ShellResult(status: 0, out: "", err: "")
    for _ in 0..<5 {
      last = await Shell.run(launchctl, ["bootstrap", Paths.domain, Paths.plist.path])
      if last.ok { break }
      try? await Task.sleep(nanoseconds: 700_000_000)
    }
    guard last.ok else { throw ServiceError(message: "launchctl bootstrap failed: \(last.err)") }
    _ = await Shell.run(launchctl, ["kickstart", Paths.serviceTarget])
    try await waitHealthy(port: port)
  }

  static func restart(port: Int) async throws {
    let r = await Shell.run(launchctl, ["kickstart", "-k", Paths.serviceTarget])
    guard r.ok else { return try await start(port: port) }
    try await waitHealthy(port: port)
  }

  private static func waitHealthy(port: Int) async throws {
    for _ in 0..<40 {
      if await LocalAPI.isHealthy(port: port) { return }
      try? await Task.sleep(nanoseconds: 500_000_000)
    }
    let err = (try? String(contentsOf: Paths.serviceErrLog, encoding: .utf8))?.split(separator: "\n").suffix(5).joined(separator: "\n") ?? ""
    throw ServiceError(message: "The service did not start.\(err.isEmpty ? "" : "\n\(err)")")
  }

  static func removeAgent() async {
    await stop(persistent: false)
    try? FileManager.default.removeItem(at: Paths.plist)
  }

  // MARK: Login item for the menu bar app

  static var opensAtLogin: Bool { SMAppService.mainApp.status == .enabled }

  static func setOpensAtLogin(_ on: Bool) {
    do {
      if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
    } catch {
      NSLog("Login item update failed: \(error.localizedDescription)")
    }
  }
}

enum VSCode {
  static func cli() -> String? {
    let candidates = [
      "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
      "\(Paths.home.path)/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
      "/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code",
      "/usr/local/bin/code",
      "/opt/homebrew/bin/code",
    ]
    return candidates.first { FileManager.default.isExecutableFile(atPath: $0) }
  }

  static func installedVersion() -> String? {
    let dir = Paths.home.appendingPathComponent(".vscode/extensions")
    let prefix = "\(Paths.extensionId)-"
    let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
    return names.filter { $0.hasPrefix(prefix) }.map { String($0.dropFirst(prefix.count)) }.max()
  }

  static var needsInstall: Bool {
    guard Paths.vsix != nil, cli() != nil else { return false }
    return installedVersion() != Paths.extensionVersion
  }

  /// Returns nil when VS Code isn't installed.
  static func install() async throws -> Bool {
    guard let code = cli(), let vsix = Paths.vsix else { return false }
    let r = await Shell.run(code, ["--install-extension", vsix.path, "--force"])
    guard r.ok else { throw ServiceError(message: "VS Code extension install failed: \(r.err)") }
    return true
  }

  static func uninstall() async {
    guard let code = cli() else { return }
    _ = await Shell.run(code, ["--uninstall-extension", Paths.extensionId])
  }
}
