import AppKit
import SwiftUI

@MainActor
final class AppModel: ObservableObject {
  static let shared = AppModel()

  @Published var env = EnvFile.load()
  @Published var launchd = ServiceManager.LaunchdState(loaded: false, running: false, pid: nil, lastExit: nil)
  @Published var status: ServiceStatus?
  @Published var busy: String?
  @Published var message: String?
  @Published var opensAtLogin = ServiceManager.opensAtLogin

  private var timer: Timer?

  var configured: Bool { env.isComplete }
  var healthy: Bool { status != nil }
  var remoteMode: String { status?.health.remoteMode ?? env["REMOTE_MODE_DEFAULT"] ?? "present" }

  var menuIcon: String {
    if !configured || (!healthy && busy == nil) { return "exclamationmark.triangle" }
    return remoteMode == "away" ? "paperplane.fill" : "paperplane"
  }

  var summary: String {
    if !configured { return "Not set up" }
    if let busy { return busy }
    guard let h = status?.health else { return launchd.loaded ? "Service not responding" : "Service stopped" }
    let tg = h.telegram == "connected" ? "Telegram connected" : "Telegram \(h.telegram)"
    return "\(tg) · \(h.remoteMode == "away" ? "Away" : "Present") mode"
  }

  func launch() async {
    refreshEnv()
    if Paths.isTranslocated {
      SetupWindow.show()
      return
    }
    if !(await ServiceManager.clearQuarantine()) {
      showRuntimeBlockedAlert()
      return
    }
    guard configured else {
      SetupWindow.show()
      startPolling()
      return
    }
    let buildId = Bundle.main.object(forInfoDictionaryKey: "CTRBuildId") as? String ?? ""
    if !ServiceManager.isInstalledFromThisBundle() {
      // First launch of the app, or the app was moved: repoint hooks + launchd at this bundle.
      await install(showWindow: true)
    } else if UserDefaults.standard.string(forKey: "installedBuildId") != buildId {
      // Same location, new build: restart so the service runs the new code.
      await install()
    } else if VSCode.needsInstall {
      _ = try? await VSCode.install()
    }
    startPolling()
    await refresh()
  }

  private func showRuntimeBlockedAlert() {
    let command = "xattr -dr com.apple.quarantine \"\(Paths.bundle.path)\""
    let alert = NSAlert()
    alert.messageText = "macOS is blocking the app's bundled runtime"
    alert.informativeText = "Copilot Remote couldn't unblock its own files. Run this in Terminal, then open the app again:\n\n\(command)"
    alert.addButton(withTitle: "Copy Command and Quit")
    alert.addButton(withTitle: "Quit")
    NSApp.activate(ignoringOtherApps: true)
    if alert.runModal() == .alertFirstButtonReturn {
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(command, forType: .string)
    }
    NSApp.terminate(nil)
  }

  func startPolling() {
    timer?.invalidate()
    timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { _ in
      Task { @MainActor in await AppModel.shared.refresh() }
    }
  }

  func refreshEnv() { env = EnvFile.load() }

  func refresh() async {
    launchd = await ServiceManager.state()
    opensAtLogin = ServiceManager.opensAtLogin
    status = configured ? try? await LocalAPI.status(env) : nil
  }

  /// Installs hooks, the launchd agent and the VS Code extension for the current configuration.
  func install(showWindow: Bool = false) async {
    await run("Installing…") {
      try await ServiceManager.installHooks()
      try await ServiceManager.start(port: self.env.port)
      if VSCode.needsInstall { _ = try? await VSCode.install() }
      ServiceManager.setOpensAtLogin(true)
      UserDefaults.standard.set(Bundle.main.object(forInfoDictionaryKey: "CTRBuildId") as? String, forKey: "installedBuildId")
    }
    if showWindow { SetupWindow.show() }
  }

  func run(_ label: String, _ work: @escaping () async throws -> Void) async {
    busy = label
    message = nil
    do {
      try await work()
    } catch {
      message = error.localizedDescription
    }
    busy = nil
    await refresh()
  }

  func setMode(_ mode: String) async {
    await run("Switching mode…") { try await LocalAPI.setMode(self.env, mode) }
  }

  func testNotification() async {
    await run("Sending test…") {
      let sent = try await LocalAPI.testNotification(self.env)
      self.message = "Test notification sent to \(sent) chat(s)."
    }
  }

  func startService() async {
    await run("Starting…") { try await ServiceManager.start(port: self.env.port) }
  }

  func stopService() async {
    await run("Stopping…") { await ServiceManager.stop(persistent: true) }
  }

  func restartService() async {
    await run("Restarting…") { try await ServiceManager.restart(port: self.env.port) }
  }

  func setKeepAwake(_ on: Bool) async {
    var e = env
    e["KEEP_AWAKE"] = on ? "true" : "false"
    await run("Restarting…") {
      try e.save()
      self.refreshEnv()
      try await ServiceManager.restart(port: self.env.port)
    }
  }

  func setOpensAtLogin(_ on: Bool) {
    ServiceManager.setOpensAtLogin(on)
    opensAtLogin = ServiceManager.opensAtLogin
  }

  func openLogs() {
    NSWorkspace.shared.open(FileManager.default.fileExists(atPath: Paths.serviceLog.path) ? Paths.serviceLog : Paths.logsDir)
  }

  func uninstall() async {
    let alert = NSAlert()
    alert.messageText = "Uninstall Copilot Remote?"
    alert.informativeText = "Stops the background service and removes the Copilot hooks, the launch agent and the VS Code extension. Afterwards, move the app to the Bin."
    alert.addButton(withTitle: "Uninstall")
    alert.addButton(withTitle: "Cancel")
    alert.showsSuppressionButton = true
    alert.suppressionButton?.title = "Also delete settings, bot token and history"
    NSApp.activate(ignoringOtherApps: true)
    guard alert.runModal() == .alertFirstButtonReturn else { return }
    let wipe = alert.suppressionButton?.state == .on
    timer?.invalidate()
    busy = "Uninstalling…"
    await ServiceManager.removeAgent()
    await ServiceManager.uninstallHooks()
    await VSCode.uninstall()
    ServiceManager.setOpensAtLogin(false)
    if wipe { try? FileManager.default.removeItem(at: Paths.ctrHome) }
    NSApp.terminate(nil)
  }
}
