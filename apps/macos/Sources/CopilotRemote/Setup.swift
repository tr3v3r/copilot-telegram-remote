import AppKit
import SwiftUI

@MainActor
final class SetupModel: ObservableObject {
  enum Step { case moveToApplications, token, link, installing, done }
  enum TaskState { case pending, running, done, skipped(String), failed(String) }
  struct Progress: Identifiable {
    let id: String
    var state: TaskState = .pending
  }

  @Published var step: Step
  @Published var token: String
  @Published var githubToken = ""
  @Published var showAdvanced = false
  @Published var bot: TGUser?
  @Published var detected: TGUser?
  @Published var manualIds = ""
  @Published var error: String?
  @Published var working = false
  @Published var progress: [Progress] = []

  private var detectTask: Task<Void, Never>?
  private var pausedService = false
  private let existing = EnvFile.load()

  init() {
    token = existing["TELEGRAM_BOT_TOKEN"] ?? ""
    step = Paths.isTranslocated ? .moveToApplications : (existing.isComplete ? .done : .token)
    if existing.isComplete { Task { await self.loadBot() } }
  }

  var existingIds: String { existing["TELEGRAM_ALLOWED_USER_IDS"] ?? "" }
  var tokenUnchanged: Bool { token.trimmingCharacters(in: .whitespaces) == existing["TELEGRAM_BOT_TOKEN"] }

  private func loadBot() async {
    bot = try? await Telegram.getMe(token)
  }

  func connect() async {
    token = token.trimmingCharacters(in: .whitespacesAndNewlines)
    error = nil
    working = true
    defer { working = false }
    do {
      bot = try await Telegram.getMe(token)
      step = .link
      startDetection()
    } catch {
      self.error = "Token rejected: \(error.localizedDescription)"
    }
  }

  /// Waits for the user to press Start in the bot chat and captures their numeric user ID.
  func startDetection() {
    detectTask?.cancel()
    detected = nil
    let token = token
    detectTask = Task {
      // The running service long-polls the same bot; Telegram allows only one getUpdates consumer.
      if await ServiceManager.state().loaded {
        pausedService = true
        await ServiceManager.stop(persistent: false)
      }
      var offset: Int64 = 0
      var conflicts = 0
      while !Task.isCancelled {
        do {
          let updates = try await Telegram.getUpdates(token, offset: offset, timeout: 20)
          for u in updates {
            offset = u.update_id + 1
            if let from = u.message?.from, u.message?.chat.type == "private", from.is_bot != true {
              detected = from
              return
            }
          }
        } catch let e as TelegramError where e.code == 409 {
          conflicts += 1
          if conflicts > 6 {
            error = "Another program is reading this bot's messages. Close it, then try again."
            return
          }
          try? await Task.sleep(nanoseconds: 3_000_000_000)
        } catch {
          if Task.isCancelled { return }
          try? await Task.sleep(nanoseconds: 3_000_000_000)
        }
      }
    }
  }

  func openBot() {
    guard let name = bot?.username else { return }
    let app = URL(string: "tg://resolve?domain=\(name)&start=setup")!
    if NSWorkspace.shared.urlForApplication(toOpen: app) != nil {
      NSWorkspace.shared.open(app)
    } else {
      NSWorkspace.shared.open(URL(string: "https://t.me/\(name)?start=setup")!)
    }
  }

  func backToToken() {
    detectTask?.cancel()
    error = nil
    step = .token
  }

  func reconfigure() {
    step = .token
  }

  func cancel() {
    detectTask?.cancel()
    if pausedService, step == .link || step == .token {
      Task { await AppModel.shared.startService() }
    }
  }

  func finish(ids newIds: String) async {
    detectTask?.cancel()
    let ids = newIds.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    guard !ids.isEmpty, ids.allSatisfy({ Int64($0) != nil }) else {
      error = "Telegram user IDs are numbers, e.g. 123456789."
      return
    }
    var merged = ids
    if tokenUnchanged {
      merged = Array(NSOrderedSet(array: existingIds.split(separator: ",").map(String.init) + ids)) as? [String] ?? ids
    }

    error = nil
    step = .installing
    progress = ["Saving settings", "Installing Copilot hooks", "Starting background service", "Installing VS Code extension"].map { Progress(id: $0) }

    var env = EnvFile.load()
    env["TELEGRAM_BOT_TOKEN"] = token
    env["TELEGRAM_ALLOWED_USER_IDS"] = merged.joined(separator: ",")
    if (env["CTR_SHARED_SECRET"] ?? "").isEmpty { env["CTR_SHARED_SECRET"] = EnvFile.generateSecret() }
    if env["CTR_HOST"] == nil { env["CTR_HOST"] = "127.0.0.1" }
    if env["CTR_PORT"] == nil { env["CTR_PORT"] = "7391" }
    if env["REMOTE_MODE_DEFAULT"] == nil { env["REMOTE_MODE_DEFAULT"] = "present" }
    let gh = githubToken.trimmingCharacters(in: .whitespacesAndNewlines)
    if !gh.isEmpty { env["GITHUB_TOKEN"] = gh }

    let steps: [() async throws -> TaskState] = [
      { try env.save(); AppModel.shared.refreshEnv(); return .done },
      { try await ServiceManager.installHooks(); return .done },
      { try await ServiceManager.start(port: env.port); return .done },
      { try await VSCode.install() ? .done : .skipped("VS Code not found") },
    ]
    for (i, work) in steps.enumerated() {
      progress[i].state = .running
      do {
        progress[i].state = try await work()
      } catch {
        progress[i].state = .failed(error.localizedDescription)
        if i < 3 { return }
      }
    }
    ServiceManager.setOpensAtLogin(true)
    UserDefaults.standard.set(Bundle.main.object(forInfoDictionaryKey: "CTRBuildId") as? String, forKey: "installedBuildId")
    AppModel.shared.startPolling()
    await AppModel.shared.refresh()
    step = .done
  }
}

struct SetupView: View {
  @ObservedObject var model: SetupModel
  @ObservedObject var app = AppModel.shared

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack(spacing: 12) {
        Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 48, height: 48)
        VStack(alignment: .leading) {
          Text("Copilot Remote").font(.title2.bold())
          Text("Control your Copilot agents from Telegram").foregroundStyle(.secondary)
        }
      }
      Divider()
      Group {
        switch model.step {
        case .moveToApplications: moveView
        case .token: tokenView
        case .link: linkView
        case .installing: installingView
        case .done: doneView
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      if let error = model.error {
        Label(error, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red).textSelection(.enabled)
      }
      Spacer(minLength: 0)
    }
    .padding(24)
    .frame(width: 500, height: 440)
  }

  private var moveView: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("Move the app to Applications first").font(.headline)
      Text("macOS is running Copilot Remote from a temporary location. Drag it into your Applications folder, then open it again.")
      Button("Quit") { NSApp.terminate(nil) }.keyboardShortcut(.defaultAction)
    }
  }

  private var tokenView: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("1. Paste your Telegram bot token").font(.headline)
      Text("In Telegram, open **@BotFather**, send `/newbot`, pick a name, and copy the token it gives you.")
        .fixedSize(horizontal: false, vertical: true)
      Button("Open @BotFather") { NSWorkspace.shared.open(URL(string: "https://t.me/BotFather")!) }.buttonStyle(.link)
      TextField("123456789:AA…", text: $model.token)
        .textFieldStyle(.roundedBorder)
        .font(.system(.body, design: .monospaced))
        .onSubmit { Task { await model.connect() } }
      DisclosureGroup("Optional: Copilot cloud agent", isExpanded: $model.showAdvanced) {
        VStack(alignment: .leading, spacing: 6) {
          Text("A fine-grained GitHub token with “Agent tasks: read” (plus “Pull requests” and “Issues: write” to send @copilot instructions).")
            .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
          SecureField("github_pat_… (leave empty to skip)", text: $model.githubToken).textFieldStyle(.roundedBorder)
        }.padding(.top, 4)
      }
      HStack {
        Spacer()
        if model.working { ProgressView().controlSize(.small) }
        Button("Continue") { Task { await model.connect() } }
          .keyboardShortcut(.defaultAction)
          .disabled(model.token.trimmingCharacters(in: .whitespaces).isEmpty || model.working)
      }
    }
  }

  private var linkView: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("2. Link your Telegram account").font(.headline)
      if let user = model.detected {
        Label("Found \(user.displayName) (id \(user.id))", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
        Text("Only this account will be able to control your Mac through the bot.").foregroundStyle(.secondary)
        HStack {
          Button("Back") { model.backToToken() }
          Spacer()
          Button("Finish setup") { Task { await model.finish(ids: String(user.id)) } }.keyboardShortcut(.defaultAction)
        }
      } else {
        Text("Open **@\(model.bot?.username ?? "your bot")** on your phone or Mac and press **Start**.")
        Button("Open @\(model.bot?.username ?? "bot") in Telegram") { model.openBot() }
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("Waiting for your message…").foregroundStyle(.secondary)
        }
        DisclosureGroup("Enter user ID manually") {
          HStack {
            TextField("123456789", text: $model.manualIds).textFieldStyle(.roundedBorder)
            Button("Use") { Task { await model.finish(ids: model.manualIds) } }.disabled(model.manualIds.isEmpty)
          }.padding(.top, 4)
        }
        HStack {
          Button("Back") { model.backToToken() }
          Spacer()
          if model.tokenUnchanged && !model.existingIds.isEmpty {
            Button("Keep current account (\(model.existingIds))") { Task { await model.finish(ids: model.existingIds) } }
          }
        }
      }
    }
  }

  private var installingView: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("3. Installing").font(.headline)
      ForEach(model.progress) { p in
        HStack(alignment: .top, spacing: 8) {
          switch p.state {
          case .pending: Image(systemName: "circle").foregroundStyle(.secondary)
          case .running: ProgressView().controlSize(.small).frame(width: 16)
          case .done: Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
          case .skipped: Image(systemName: "minus.circle").foregroundStyle(.secondary)
          case .failed: Image(systemName: "xmark.circle.fill").foregroundStyle(.red)
          }
          VStack(alignment: .leading) {
            Text(p.id)
            if case let .skipped(why) = p.state { Text(why).font(.caption).foregroundStyle(.secondary) }
            if case let .failed(why) = p.state { Text(why).font(.caption).foregroundStyle(.red).textSelection(.enabled) }
          }
        }
      }
      if model.progress.contains(where: { if case .failed = $0.state { return true } else { return false } }) {
        HStack {
          Button("Open logs") { app.openLogs() }
          Spacer()
          Button("Back") { model.backToToken() }
        }
      }
    }
  }

  private var doneView: some View {
    VStack(alignment: .leading, spacing: 12) {
      Label("You're all set", systemImage: "checkmark.seal.fill").font(.headline).foregroundStyle(.green)
      if let bot = model.bot?.username {
        Text("Bot: **@\(bot)** · Status: \(app.summary)")
      } else {
        Text("Status: \(app.summary)")
      }
      VStack(alignment: .leading, spacing: 4) {
        Text("• Restart running `copilot` sessions and reload VS Code windows so they load the hooks.")
        Text("• Before you leave, send **/away** to the bot (or use the menu bar icon) so approvals go to your phone.")
        Text("• Keep the Mac powered on and awake while you're away.")
      }.fixedSize(horizontal: false, vertical: true)
      HStack {
        Button("Change bot or account…") { model.reconfigure() }
        Spacer()
        Button("Done") { SetupWindow.close() }.keyboardShortcut(.defaultAction)
      }
    }
  }
}

@MainActor
enum SetupWindow {
  private static var window: NSWindow?
  private static var model: SetupModel?
  private static var delegate = Delegate()

  final class Delegate: NSObject, NSWindowDelegate {
    func windowWillClose(_ notification: Notification) {
      Task { @MainActor in
        SetupWindow.model?.cancel()
        SetupWindow.window = nil
        SetupWindow.model = nil
      }
    }
  }

  static func show() {
    if window == nil {
      let model = SetupModel()
      let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 500, height: 440), styleMask: [.titled, .closable], backing: .buffered, defer: false)
      w.title = "Copilot Remote"
      w.isReleasedWhenClosed = false
      w.contentView = NSHostingView(rootView: SetupView(model: model))
      w.delegate = delegate
      w.center()
      window = w
      self.model = model
    }
    NSApp.activate(ignoringOtherApps: true)
    window?.makeKeyAndOrderFront(nil)
  }

  static func close() {
    window?.close()
  }
}
