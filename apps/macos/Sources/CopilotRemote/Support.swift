import Foundation

enum Paths {
  static let label = "com.copilot-telegram-remote"
  static let extensionId = "local.copilot-telegram-remote"
  static let home = FileManager.default.homeDirectoryForCurrentUser

  static var ctrHome: URL { home.appendingPathComponent("Library/Application Support/copilot-telegram-remote", isDirectory: true) }
  static var envFile: URL { ctrHome.appendingPathComponent(".env") }
  static var logsDir: URL { ctrHome.appendingPathComponent("logs", isDirectory: true) }
  static var dataDir: URL { ctrHome.appendingPathComponent("data", isDirectory: true) }
  static var serviceLog: URL { logsDir.appendingPathComponent("service.log") }
  static var serviceErrLog: URL { logsDir.appendingPathComponent("service.err.log") }
  static var plist: URL { home.appendingPathComponent("Library/LaunchAgents/\(label).plist") }
  static var hooksFile: URL {
    let base = ProcessInfo.processInfo.environment["COPILOT_HOME"].map { URL(fileURLWithPath: $0) } ?? home.appendingPathComponent(".copilot")
    return base.appendingPathComponent("hooks/copilot-telegram-remote.json")
  }

  static var bundle: URL { Bundle.main.bundleURL }
  static var node: URL { bundle.appendingPathComponent("Contents/Helpers/node") }
  static var server: URL { Bundle.main.resourceURL!.appendingPathComponent("server", isDirectory: true) }
  static var mainJS: URL { server.appendingPathComponent("apps/server/dist/main.js") }
  static var cliJS: URL { server.appendingPathComponent("apps/server/dist/cli.js") }
  static var hookJS: URL { server.appendingPathComponent("packages/adapters/cli/dist/hook.js") }
  static var vsix: URL? { Bundle.main.url(forResource: "copilot-telegram-remote", withExtension: "vsix") }
  static var extensionVersion: String? { Bundle.main.object(forInfoDictionaryKey: "CTRExtensionVersion") as? String }

  /// Gatekeeper runs quarantined apps from a random read-only path; hooks and launchd must not point there.
  static var isTranslocated: Bool { bundle.path.contains("/AppTranslocation/") }
  static var domain: String { "gui/\(getuid())" }
  static var serviceTarget: String { "\(domain)/\(label)" }
}

struct ShellResult {
  let status: Int32
  let out: String
  let err: String
  var ok: Bool { status == 0 }
}

enum Shell {
  static func run(_ executable: String, _ args: [String], env: [String: String] = [:]) async -> ShellResult {
    await withCheckedContinuation { cont in
      DispatchQueue.global(qos: .userInitiated).async {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: executable)
        p.arguments = args
        p.environment = ProcessInfo.processInfo.environment.merging(env) { $1 }
        let out = Pipe(), err = Pipe()
        p.standardOutput = out
        p.standardError = err
        p.standardInput = FileHandle.nullDevice
        do {
          try p.run()
        } catch {
          cont.resume(returning: ShellResult(status: -1, out: "", err: error.localizedDescription))
          return
        }
        var errData = Data()
        let group = DispatchGroup()
        group.enter()
        DispatchQueue.global().async {
          errData = err.fileHandleForReading.readDataToEndOfFile()
          group.leave()
        }
        let outData = out.fileHandleForReading.readDataToEndOfFile()
        group.wait()
        p.waitUntilExit()
        cont.resume(returning: ShellResult(
          status: p.terminationStatus,
          out: String(decoding: outData, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines),
          err: String(decoding: errData, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)))
      }
    }
  }
}

/// Reads and writes $CTR_HOME/.env in the same KEY=value format as the Node setup command.
struct EnvFile {
  private(set) var entries: [(key: String, value: String)] = []

  static func load() -> EnvFile {
    var env = EnvFile()
    guard let text = try? String(contentsOf: Paths.envFile, encoding: .utf8) else { return env }
    let re = try! NSRegularExpression(pattern: #"^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$"#)
    for line in text.components(separatedBy: .newlines) {
      let ns = line as NSString
      guard let m = re.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) else { continue }
      var value = ns.substring(with: m.range(at: 2))
      if value.count >= 2, let f = value.first, f == "\"" || f == "'", value.last == f {
        value = String(value.dropFirst().dropLast())
      }
      env[ns.substring(with: m.range(at: 1))] = value
    }
    return env
  }

  subscript(key: String) -> String? {
    get { entries.first { $0.key == key }?.value }
    set {
      if let i = entries.firstIndex(where: { $0.key == key }) {
        if let newValue { entries[i].value = newValue } else { entries.remove(at: i) }
      } else if let newValue {
        entries.append((key, newValue))
      }
    }
  }

  var isComplete: Bool {
    !(self["TELEGRAM_BOT_TOKEN"] ?? "").isEmpty && !(self["TELEGRAM_ALLOWED_USER_IDS"] ?? "").isEmpty && !(self["CTR_SHARED_SECRET"] ?? "").isEmpty
  }
  var port: Int { Int(self["CTR_PORT"] ?? "") ?? 7391 }
  var keepAwake: Bool { ["true", "1", "yes"].contains((self["KEEP_AWAKE"] ?? "").lowercased()) }

  func save() throws {
    let fm = FileManager.default
    try fm.createDirectory(at: Paths.ctrHome, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    var lines = ["# copilot-telegram-remote configuration (written by the Copilot Remote app). Keep this file private."]
    lines += entries.map { "\($0.key)=\($0.value)" }
    let data = Data((lines.joined(separator: "\n") + "\n").utf8)
    if !fm.fileExists(atPath: Paths.envFile.path) {
      fm.createFile(atPath: Paths.envFile.path, contents: nil, attributes: [.posixPermissions: 0o600])
    }
    try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: Paths.envFile.path)
    let handle = try FileHandle(forWritingTo: Paths.envFile)
    defer { try? handle.close() }
    try handle.truncate(atOffset: 0)
    try handle.write(contentsOf: data)
  }

  static func generateSecret() -> String {
    var bytes = [UInt8](repeating: 0, count: 32)
    precondition(SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess)
    return bytes.map { String(format: "%02x", $0) }.joined()
  }
}
