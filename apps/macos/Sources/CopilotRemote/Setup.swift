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
  @State private var manualOpen = false

  var body: some View {
    VStack(spacing: 18) {
      header
      Group {
        switch model.step {
        case .moveToApplications: moveView
        case .token: tokenView
        case .link: linkView
        case .installing: installingView
        case .done: doneView
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    }
    .padding(.horizontal, 24)
    .padding(.top, 30)
    .padding(.bottom, 22)
    .frame(width: 500, height: 560)
    .background(Color(nsColor: PopoverBackgroundView.color))
  }

  private var header: some View {
    VStack(spacing: 6) {
      Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 56, height: 56)
      Text("Copilot Remote").font(.system(size: 20, weight: .semibold))
      Text("Control your Copilot agents from Telegram").font(.system(size: 13)).foregroundStyle(.secondary)
    }
    .frame(maxWidth: .infinity)
  }

  /// A step: section label, card, error, and the action buttons pinned to the bottom of the window.
  private func stepPage<Content: View, Actions: View>(_ title: String, @ViewBuilder content: () -> Content, @ViewBuilder actions: () -> Actions) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      SectionLabel(title)
      Card {
        content()
        if let error = model.error {
          Label(error, systemImage: "exclamationmark.triangle.fill")
            .font(.system(size: 12)).foregroundStyle(.red)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
        }
      }
      Spacer(minLength: 12)
      HStack(spacing: 10) { actions() }
    }
  }

  private var moveView: some View {
    stepPage("Move to Applications") {
      Text("macOS is running Copilot Remote from a temporary location. Drag it into your Applications folder, then open it again.")
        .font(.system(size: 13)).fixedSize(horizontal: false, vertical: true)
    } actions: {
      PrimaryButton("Quit") { NSApp.terminate(nil) }
    }
  }

  private var tokenView: some View {
    stepPage("Step 1 of 3 · Bot token") {
      Text("In Telegram, open **@BotFather**, send `/newbot`, pick a name, and copy the token it gives you.")
        .font(.system(size: 13)).fixedSize(horizontal: false, vertical: true)
      Chip("Open @BotFather", icon: "paperplane") { NSWorkspace.shared.open(URL(string: "https://t.me/BotFather")!) }
      TextField("123456789:AA…", text: $model.token)
        .font(.system(size: 13, design: .monospaced))
        .modifier(FieldStyle())
        .onSubmit { Task { await model.connect() } }
      Divider()
      Disclosure("Copilot cloud agent (optional)", isOpen: $model.showAdvanced)
      if model.showAdvanced {
        Hint("A fine-grained GitHub token with “Agent tasks: read” (plus “Pull requests” and “Issues: write” to send @copilot instructions).")
        SecureField("github_pat_… (leave empty to skip)", text: $model.githubToken).modifier(FieldStyle())
      }
    } actions: {
      if model.working { ProgressView().controlSize(.small) }
      PrimaryButton("Continue") { Task { await model.connect() } }
        .disabled(model.token.trimmingCharacters(in: .whitespaces).isEmpty || model.working)
    }
  }

  private var linkView: some View {
    stepPage("Step 2 of 3 · Link your account") {
      if let user = model.detected {
        Row("Found \(user.displayName)", subtitle: "Telegram user ID \(user.id)") {
          Image(systemName: "checkmark.circle.fill").font(.system(size: 20)).foregroundStyle(.green)
        }
        Hint("Only this account will be able to control your Mac through the bot.")
      } else {
        Text("Open **@\(model.bot?.username ?? "your bot")** on your phone or Mac and press **Start**.")
          .font(.system(size: 13)).fixedSize(horizontal: false, vertical: true)
        Chip("Open @\(model.bot?.username ?? "bot") in Telegram", icon: "paperplane", selected: true) { model.openBot() }
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("Waiting for your message…").font(.system(size: 13)).foregroundStyle(.secondary)
        }
        Divider()
        Disclosure("Enter user ID manually", isOpen: $manualOpen)
        if manualOpen {
          HStack(spacing: 8) {
            TextField("123456789", text: $model.manualIds).modifier(FieldStyle())
            Chip("Use") { Task { await model.finish(ids: model.manualIds) } }
              .frame(width: 80)
              .disabled(model.manualIds.isEmpty)
          }
        }
      }
    } actions: {
      FooterButton("Back", icon: "chevron.left") { model.backToToken() }
      if let user = model.detected {
        PrimaryButton("Finish setup") { Task { await model.finish(ids: String(user.id)) } }
      } else if model.tokenUnchanged && !model.existingIds.isEmpty {
        FooterButton("Keep current account", icon: "person.crop.circle") { Task { await model.finish(ids: model.existingIds) } }
      }
    }
  }

  private var failed: Bool {
    model.progress.contains { if case .failed = $0.state { return true } else { return false } }
  }

  private var installingView: some View {
    stepPage("Step 3 of 3 · Installing") {
      VStack(spacing: 0) {
        ForEach(Array(model.progress.enumerated()), id: \.element.id) { idx, p in
          if idx > 0 { Divider().padding(.leading, 30) }
          HStack(alignment: .top, spacing: 10) {
            Group {
              switch p.state {
              case .pending: Image(systemName: "circle").foregroundStyle(.tertiary)
              case .running: ProgressView().controlSize(.small)
              case .done: Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
              case .skipped: Image(systemName: "minus.circle.fill").foregroundStyle(.secondary)
              case .failed: Image(systemName: "xmark.circle.fill").foregroundStyle(.red)
              }
            }
            .font(.system(size: 16))
            .frame(width: 20, height: 20)
            VStack(alignment: .leading, spacing: 2) {
              Text(p.id).font(.system(size: 13, weight: .medium))
              if case let .skipped(why) = p.state { Text(why).font(.system(size: 11)).foregroundStyle(.secondary) }
              if case let .failed(why) = p.state { Text(why).font(.system(size: 11)).foregroundStyle(.red).textSelection(.enabled) }
            }
            Spacer(minLength: 0)
          }
          .padding(.vertical, 8)
        }
      }
    } actions: {
      if failed {
        FooterButton("Open logs", icon: "doc.text") { app.openLogs() }
        FooterButton("Back", icon: "chevron.left") { model.backToToken() }
      }
    }
  }

  private var doneView: some View {
    stepPage("All set") {
      Row(model.bot?.username.map { "@\($0)" } ?? "Your bot", subtitle: app.summary) {
        Image(systemName: "checkmark.seal.fill").font(.system(size: 22)).foregroundStyle(.green)
      }
      Divider()
      Tip("arrow.clockwise", "Restart running `copilot` sessions and reload VS Code windows so they load the hooks.")
      Tip("paperplane", "Before you leave, send **/away** to the bot (or use the menu bar icon) so approvals go to your phone.")
      Tip("moon.zzz", "Keep the Mac powered on and awake while you're away.")
    } actions: {
      FooterButton("Change bot or account…", icon: "arrow.triangle.2.circlepath") { model.reconfigure() }
      PrimaryButton("Done") { SetupWindow.close() }
    }
  }
}

struct Tip: View {
  let icon: String
  let text: LocalizedStringKey

  init(_ icon: String, _ text: LocalizedStringKey) {
    self.icon = icon
    self.text = text
  }

  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: icon)
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(Color.accentColor)
        .frame(width: 24, height: 24)
        .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(Color.accentColor.opacity(0.12)))
      Text(text).font(.system(size: 13)).fixedSize(horizontal: false, vertical: true)
    }
  }
}

struct FieldStyle: ViewModifier {
  func body(content: Content) -> some View {
    content
      .textFieldStyle(.plain)
      .padding(.horizontal, 10)
      .frame(height: 32)
      .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color(white: 0.955)))
      .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Color.black.opacity(0.08)))
  }
}

/// Filled accent button for the main action of a step (Return triggers it).
struct PrimaryButton: View {
  let title: String
  let action: () -> Void
  @Environment(\.isEnabled) private var isEnabled

  init(_ title: String, action: @escaping () -> Void) {
    self.title = title
    self.action = action
  }

  var body: some View {
    Button(action: action) {
      Text(title).font(.system(size: 13, weight: .semibold)).frame(maxWidth: .infinity, minHeight: 34)
    }
    .buttonStyle(PrimaryButtonStyle())
    .keyboardShortcut(.defaultAction)
    .opacity(isEnabled ? 1 : 0.5)
  }
}

struct PrimaryButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .foregroundStyle(.white)
      .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.accentColor.opacity(configuration.isPressed ? 0.8 : 1)))
      .scaleEffect(configuration.isPressed ? 0.98 : 1)
      .animation(.spring(response: 0.25, dampingFraction: 0.7), value: configuration.isPressed)
      .contentShape(Rectangle())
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
      let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 500, height: 560), styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
      w.title = "Copilot Remote"
      w.titleVisibility = .hidden
      w.titlebarAppearsTransparent = true
      w.isMovableByWindowBackground = true
      w.appearance = NSAppearance(named: .aqua)
      w.backgroundColor = PopoverBackgroundView.color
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
