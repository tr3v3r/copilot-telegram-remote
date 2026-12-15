import AppKit
import SwiftUI

@main
struct CopilotRemoteApp: App {
  @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
  @StateObject private var model = AppModel.shared

  var body: some Scene {
    MenuBarExtra {
      MenuContent().environmentObject(model)
    } label: {
      Image(systemName: model.menuIcon)
    }
    .menuBarExtraStyle(.window)
  }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
  func applicationDidFinishLaunching(_ notification: Notification) {
    Task { @MainActor in await AppModel.shared.launch() }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    Task { @MainActor in SetupWindow.show() }
    return true
  }
}

struct MenuContent: View {
  @EnvironmentObject var model: AppModel

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Circle().fill(model.healthy ? Color.green : Color.red).frame(width: 8, height: 8)
        Text(model.summary).font(.headline)
        Spacer()
        if model.busy != nil { ProgressView().controlSize(.small) }
      }

      if !model.configured {
        Button("Set up…") { SetupWindow.show() }
      } else if model.healthy {
        Picker("", selection: Binding(get: { model.remoteMode }, set: { m in Task { await model.setMode(m) } })) {
          Text("💻 Present").tag("present")
          Text("🏃 Away").tag("away")
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        Text(model.remoteMode == "away"
             ? "Approvals and questions go to Telegram."
             : "Answer prompts on the Mac; Telegram only notifies.")
          .font(.caption).foregroundStyle(.secondary)
        sessions
      }

      if let message = model.message {
        Text(message).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
      }

      Divider()
      if model.configured {
        if model.healthy {
          item("Send test notification", "bell") { await model.testNotification() }
          item("Restart service", "arrow.clockwise") { await model.restartService() }
          item("Stop service", "stop.circle") { await model.stopService() }
        } else {
          item("Start service", "play.circle") { await model.startService() }
        }
        Toggle("Keep Mac awake", isOn: Binding(get: { model.env.keepAwake }, set: { v in Task { await model.setKeepAwake(v) } }))
          .toggleStyle(.checkbox)
          .disabled(model.busy != nil)
        Toggle("Show menu bar icon at login", isOn: Binding(get: { model.opensAtLogin }, set: { model.setOpensAtLogin($0) }))
          .toggleStyle(.checkbox)
        Divider()
      }
      MenuButton("Setup & account…", "gearshape") { SetupWindow.show() }
      MenuButton("Open logs", "doc.text") { model.openLogs() }
      MenuButton("Uninstall…", "trash") { Task { await model.uninstall() } }
      MenuButton("Quit menu bar app", "power") { NSApp.terminate(nil) }
      Text("The service keeps running after you quit this menu.").font(.caption2).foregroundStyle(.secondary)
    }
    .padding(14)
    .frame(width: 300)
    .task { await model.refresh() }
  }

  @ViewBuilder private var sessions: some View {
    if let s = model.status {
      let h = s.health
      Text("\(h.activeSessions) active session(s) · \(h.vscodeInstances) VS Code window(s)\(s.pendingInteractions > 0 ? " · \(s.pendingInteractions) waiting" : "")")
        .font(.caption)
      ForEach(s.sessions.prefix(6)) { session in
        HStack(spacing: 6) {
          Text("#\(session.ref)").monospacedDigit().foregroundStyle(.secondary)
          Text(session.agentType == "cli" ? "CLI" : session.agentType == "vscode" ? "VS Code" : "Cloud")
          Text(session.repoName ?? "").lineLimit(1).truncationMode(.middle)
          Spacer()
          Text(session.status).foregroundStyle(.secondary)
        }.font(.caption)
      }
    }
  }

  private func item(_ title: String, _ icon: String, _ action: @escaping () async -> Void) -> some View {
    MenuButton(title, icon) { Task { await action() } }.disabled(model.busy != nil)
  }
}

struct MenuButton: View {
  let title: String
  let icon: String
  let action: () -> Void
  init(_ title: String, _ icon: String, action: @escaping () -> Void) {
    self.title = title
    self.icon = icon
    self.action = action
  }

  var body: some View {
    Button(action: action) {
      Label(title, systemImage: icon).frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}
