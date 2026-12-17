import AppKit
import Combine
import SwiftUI

@main
struct CopilotRemoteApp: App {
  @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

  // The menu bar item is an AppKit status item with a popover (see StatusBarController).
  var body: some Scene {
    Settings { EmptyView() }
  }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
  private var statusBar: StatusBarController?

  func applicationDidFinishLaunching(_ notification: Notification) {
    Task { @MainActor in
      self.statusBar = StatusBarController(model: AppModel.shared)
      await AppModel.shared.launch()
    }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    Task { @MainActor in SetupWindow.show() }
    return true
  }
}

enum MenuTab: String, CaseIterable {
  case remote, sessions, service, awake

  var icon: String {
    switch self {
    case .remote: return "paperplane"
    case .sessions: return "bubble.left.and.bubble.right"
    case .service: return "server.rack"
    case .awake: return "moon.zzz"
    }
  }

  var selectedIcon: String { self == .service ? icon : "\(icon).fill" }

  var title: String {
    switch self {
    case .remote: return "Remote mode"
    case .sessions: return "Sessions"
    case .service: return "Service"
    case .awake: return "Keep awake"
    }
  }
}

/// Solid fill behind the popover (arrow included), replacing the translucent system material.
final class PopoverBackgroundView: NSView {
  static let color = NSColor(srgbRed: 0.955, green: 0.958, blue: 0.97, alpha: 1)

  override func draw(_ dirtyRect: NSRect) {
    Self.color.setFill()
    bounds.fill()
  }
}

/// Menu bar icon that opens the menu as a light popover with an arrow pointing at the icon.
@MainActor
final class StatusBarController: NSObject {
  private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  private let popover = NSPopover()
  private let model: AppModel
  private var iconName = ""
  private var observer: AnyCancellable?

  init(model: AppModel) {
    self.model = model
    super.init()
    let hosting = NSHostingController(rootView: MenuContent().environmentObject(model))
    hosting.sizingOptions = .preferredContentSize
    popover.contentViewController = hosting
    popover.behavior = .transient
    popover.animates = true
    popover.appearance = NSAppearance(named: .aqua)
    item.button?.target = self
    item.button?.action = #selector(toggle)
    updateIcon()
    observer = model.objectWillChange.sink { [weak self] _ in
      DispatchQueue.main.async { self?.updateIcon() }
    }
  }

  private func updateIcon() {
    let name = model.menuIcon
    guard name != iconName, let button = item.button else { return }
    iconName = name
    let image = NSImage(systemSymbolName: name, accessibilityDescription: "Copilot Remote")
    image?.isTemplate = true
    button.image = image
  }

  /// The popover's frame view draws its shape (rounded corners and the arrow); a view added to it is clipped to that shape.
  private func installOpaqueBackground() {
    guard let frameView = popover.contentViewController?.view.window?.contentView?.superview,
          !frameView.subviews.contains(where: { $0 is PopoverBackgroundView }) else { return }
    let background = PopoverBackgroundView(frame: frameView.bounds)
    background.autoresizingMask = [.width, .height]
    frameView.addSubview(background, positioned: .below, relativeTo: nil)
  }

  @objc private func toggle() {
    guard let button = item.button else { return }
    if popover.isShown {
      popover.performClose(nil)
      return
    }
    Task { await model.refresh() }
    popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
    installOpaqueBackground()
    // A transient popover closes on outside clicks only while the app is active.
    NSApp.activate(ignoringOtherApps: true)
    popover.contentViewController?.view.window?.makeKey()
  }
}

struct MenuContent: View {
  @EnvironmentObject var model: AppModel
  @AppStorage("menuTab") private var tab = MenuTab.remote
  @State private var advanced = false
  @Namespace private var tabSelection

  var body: some View {
    VStack(spacing: 14) {
      header
      if model.configured {
        tabBar
        pages
      } else {
        Card {
          Text("Connect your Telegram bot to start monitoring Copilot sessions.")
            .font(.system(size: 13)).foregroundStyle(.secondary)
          Chip("Set up…", icon: "sparkles", selected: true) { SetupWindow.show() }
        }
      }
      HStack(spacing: 10) {
        FooterButton("Settings", icon: "gearshape") { SetupWindow.show() }
        FooterButton("Quit", icon: "power") { NSApp.terminate(nil) }
      }
    }
    .padding(16)
    .frame(width: 340)
    .task { await model.refresh() }
  }

  // MARK: header and tabs

  private var header: some View {
    VStack(spacing: 6) {
      Image(systemName: model.remoteMode == "away" && model.healthy ? "paperplane.circle.fill" : "paperplane.circle")
        .font(.system(size: 40, weight: .regular))
        .foregroundStyle(.primary)
        .symbolRenderingMode(.hierarchical)
      HStack(spacing: 6) {
        ZStack {
          if model.busy != nil {
            ProgressView().controlSize(.mini).scaleEffect(0.8)
          } else {
            Circle().fill(model.healthy ? Color.green : Color.red).frame(width: 7, height: 7)
          }
        }
        .frame(width: 12, height: 12)
        Text(model.summary).font(.system(size: 12, weight: .medium)).foregroundStyle(.secondary).lineLimit(1)
      }
    }
    .frame(maxWidth: .infinity)
    .padding(.top, 2)
  }

  private var tabBar: some View {
    HStack(spacing: 4) {
      ForEach(MenuTab.allCases, id: \.self) { t in
        Button { tab = t } label: {
          ZStack(alignment: .topTrailing) {
            Image(systemName: tab == t ? t.selectedIcon : t.icon)
              .font(.system(size: 16))
              .frame(maxWidth: .infinity, minHeight: 38)
              .foregroundStyle(tab == t ? Color.accentColor : Color.secondary)
              .background {
                if tab == t {
                  RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(Color.accentColor.opacity(0.16))
                    .matchedGeometryEffect(id: "tab", in: tabSelection)
                }
              }
            if t == .sessions, let n = model.status?.pendingInteractions, n > 0 {
              Text("\(n)")
                .font(.system(size: 9, weight: .bold)).foregroundStyle(.white)
                .padding(.horizontal, 4).frame(minWidth: 15, minHeight: 15)
                .background(Capsule().fill(Color.orange))
                .offset(x: -8, y: 3)
            }
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(t.title)
      }
    }
    .padding(5)
    .background(Panel(cornerRadius: 14))
    .animation(.spring(response: 0.35, dampingFraction: 0.85), value: tab)
  }

  /// All pages are stacked and only the selected one is visible, so the popover keeps the height of the tallest
  /// page. A menu bar extra window that changes height while open redraws out of place.
  private var pages: some View {
    ZStack(alignment: .top) {
      ForEach(MenuTab.allCases, id: \.self) { t in
        page(t, showMessage: tab == t) { content(for: t) }
          .opacity(tab == t ? 1 : 0)
          .allowsHitTesting(tab == t)
          .accessibilityHidden(tab != t)
      }
      // Reserve room for the tallest variants: Advanced expanded and a full session list.
      page(.service) { serviceTab(showAdvanced: true) }.hidden()
      page(.sessions) { sessionsPlaceholder }.hidden()
    }
    .animation(.easeInOut(duration: 0.18), value: tab)
  }

  private func page<Content: View>(_ t: MenuTab, showMessage: Bool = false, @ViewBuilder _ content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      SectionLabel(t.title)
      Card {
        content()
        if showMessage, let message = model.message {
          Text(message)
            .font(.system(size: 12)).foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
        }
      }
    }
  }

  @ViewBuilder private func content(for t: MenuTab) -> some View {
    switch t {
    case .remote: remoteTab
    case .sessions: sessionsTab
    case .service: serviceTab(showAdvanced: advanced)
    case .awake: awakeTab
    }
  }

  private var sessionsPlaceholder: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 8) {
        Stat("0", "Active")
        Stat("0", "Waiting")
        Stat("0", "VS Code")
      }
      VStack(spacing: 0) {
        ForEach(0..<5, id: \.self) { n in
          if n > 0 { Divider().padding(.leading, 34) }
          SessionRow(session: ServiceSession(ref: n, id: "\(n)", agentType: "cli", repoName: "placeholder", status: "WORKING"))
        }
      }
    }
  }

  // MARK: tabs

  @ViewBuilder private var remoteTab: some View {
    if model.healthy {
      Row(model.remoteMode == "away" ? "Approvals and questions go to Telegram" : "Answer prompts on the Mac") {
        Toggle("", isOn: Binding(get: { model.remoteMode == "away" }, set: { on in Task { await model.setMode(on ? "away" : "present") } }))
          .toggleStyle(.switch).labelsHidden().controlSize(.small)
      }
      HStack(spacing: 8) {
        Chip("Present", icon: "desktopcomputer", selected: model.remoteMode != "away") { Task { await model.setMode("present") } }
        Chip("Away", icon: "figure.walk", selected: model.remoteMode == "away") { Task { await model.setMode("away") } }
      }
      .disabled(model.busy != nil)
      Hint(model.remoteMode == "away" ? "Telegram is in charge: approve, answer and instruct from your phone." : "Telegram only notifies. Switch to Away when you leave the Mac.")
      Divider()
      Row("Away when the screen is locked", subtitle: "Back to Present when you unlock, unless you changed the mode yourself") {
        Toggle("", isOn: Binding(get: { model.autoAwayOnLock }, set: { model.setAutoAwayOnLock($0) }))
          .toggleStyle(.switch).labelsHidden().controlSize(.small)
      }
    } else {
      offline
    }
  }

  @ViewBuilder private var sessionsTab: some View {
    if let s = model.status {
      let h = s.health
      HStack(spacing: 8) {
        Stat("\(h.activeSessions)", "Active")
        Stat("\(s.pendingInteractions)", "Waiting", highlight: s.pendingInteractions > 0)
        Stat("\(h.vscodeInstances)", "VS Code")
      }
      if s.sessions.isEmpty {
        Hint("No active sessions. Start copilot in a terminal or use Agent mode in VS Code.")
      } else {
        VStack(spacing: 0) {
          ForEach(Array(s.sessions.prefix(5).enumerated()), id: \.element.id) { idx, session in
            if idx > 0 { Divider().padding(.leading, 34) }
            SessionRow(session: session)
          }
        }
      }
    } else {
      offline
    }
  }

  @ViewBuilder private func serviceTab(showAdvanced: Bool) -> some View {
    Row(model.healthy ? "Running · Telegram \(model.status?.health.telegram ?? "")" : "Service is not running") {
      Circle().fill(model.healthy ? Color.green : Color.red).frame(width: 9, height: 9)
    }
    LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
      if model.healthy {
        Chip("Test", icon: "bell") { Task { await model.testNotification() } }
        Chip("Restart", icon: "arrow.clockwise") { Task { await model.restartService() } }
        Chip("Stop", icon: "stop.circle") { Task { await model.stopService() } }
      } else {
        Chip("Start", icon: "play.circle", selected: true) { Task { await model.startService() } }
      }
      Chip("Logs", icon: "doc.text") { model.openLogs() }
    }
    .disabled(model.busy != nil)
    Hint("The service keeps running after you quit this menu.")
    Disclosure("Advanced", isOpen: $advanced)
    if showAdvanced {
      Divider()
      Row("Uninstall Copilot Remote", subtitle: "Removes hooks, the launch agent and the VS Code extension") {
        Button("Uninstall…") { Task { await model.uninstall() } }.controlSize(.small)
      }
    }
  }

  @ViewBuilder private var awakeTab: some View {
    Row(model.env.keepAwake ? "The Mac stays awake while the service runs" : "The Mac follows its normal energy rules") {
      Toggle("", isOn: Binding(get: { model.env.keepAwake }, set: { v in Task { await model.setKeepAwake(v) } }))
        .toggleStyle(.switch).labelsHidden().controlSize(.small)
        .disabled(model.busy != nil)
    }
    Hint("Keeps approvals flowing to Telegram while you're away. Changing it restarts the service.")
    Divider()
    Row("Show menu bar icon at login", subtitle: "The background service starts at login either way") {
      Toggle("", isOn: Binding(get: { model.opensAtLogin }, set: { model.setOpensAtLogin($0) }))
        .toggleStyle(.switch).labelsHidden().controlSize(.small)
    }
  }

  private var offline: some View {
    VStack(alignment: .leading, spacing: 10) {
      Hint("The background service isn't responding.")
      Chip("Start service", icon: "play.circle", selected: true) { Task { await model.startService() } }
        .disabled(model.busy != nil)
    }
  }
}

// MARK: building blocks

/// Rounded, softly tinted surface used for the tab bar and cards.
struct Panel: View {
  var cornerRadius: CGFloat = 14

  var body: some View {
    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
      .fill(Color.white)
      .overlay(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous).strokeBorder(Color.black.opacity(0.08)))
  }
}

struct Card<Content: View>: View {
  @ViewBuilder let content: Content

  var body: some View {
    VStack(alignment: .leading, spacing: 12) { content }
      .padding(14)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Panel())
  }
}

struct SectionLabel: View {
  let text: String
  init(_ text: String) { self.text = text }

  var body: some View {
    Text(text.uppercased())
      .font(.system(size: 11, weight: .semibold))
      .tracking(0.8)
      .foregroundStyle(.secondary)
      .padding(.leading, 2)
  }
}

struct Hint: View {
  let text: String
  init(_ text: String) { self.text = text }

  var body: some View {
    Text(text).font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
  }
}

struct Row<Accessory: View>: View {
  let title: String
  var subtitle: String?
  @ViewBuilder let accessory: Accessory

  init(_ title: String, subtitle: String? = nil, @ViewBuilder accessory: () -> Accessory) {
    self.title = title
    self.subtitle = subtitle
    self.accessory = accessory()
  }

  var body: some View {
    HStack(spacing: 10) {
      VStack(alignment: .leading, spacing: 2) {
        Text(title).font(.system(size: 13, weight: subtitle == nil ? .regular : .medium))
          .foregroundStyle(subtitle == nil ? .secondary : .primary)
          .fixedSize(horizontal: false, vertical: true)
        if let subtitle { Text(subtitle).font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
      }
      Spacer(minLength: 8)
      accessory
    }
  }
}

struct Chip: View {
  let title: String
  var icon: String?
  var selected = false
  let action: () -> Void

  init(_ title: String, icon: String? = nil, selected: Bool = false, action: @escaping () -> Void) {
    self.title = title
    self.icon = icon
    self.selected = selected
    self.action = action
  }

  var body: some View {
    Button(action: action) {
      HStack(spacing: 5) {
        if let icon { Image(systemName: icon).font(.system(size: 12)) }
        Text(title).lineLimit(1)
      }
      .font(.system(size: 13, weight: .semibold))
      .frame(maxWidth: .infinity, minHeight: 30)
    }
    .buttonStyle(ChipStyle(selected: selected))
  }
}

struct ChipStyle: ButtonStyle {
  var selected: Bool
  @Environment(\.isEnabled) private var isEnabled
  @State private var hovering = false

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .foregroundStyle(selected ? Color.accentColor : Color.primary.opacity(0.85))
      .background(
        Capsule(style: .continuous).fill(
          selected ? Color.accentColor.opacity(configuration.isPressed ? 0.26 : 0.16)
            : Color(white: configuration.isPressed ? 0.85 : hovering ? 0.89 : 0.925)
        )
      )
      .scaleEffect(configuration.isPressed ? 0.96 : 1)
      .opacity(isEnabled ? 1 : 0.5)
      .animation(.spring(response: 0.25, dampingFraction: 0.7), value: configuration.isPressed)
      .animation(.easeOut(duration: 0.15), value: hovering)
      .onHover { hovering = $0 }
      .contentShape(Capsule())
  }
}

struct Stat: View {
  let value: String
  let label: String
  var highlight = false

  init(_ value: String, _ label: String, highlight: Bool = false) {
    self.value = value
    self.label = label
    self.highlight = highlight
  }

  var body: some View {
    VStack(spacing: 1) {
      Text(value).font(.system(size: 20, weight: .bold, design: .rounded)).monospacedDigit()
        .foregroundStyle(highlight ? Color.orange : Color.primary)
        .contentTransition(.numericText())
      Text(label.uppercased()).font(.system(size: 9, weight: .semibold)).tracking(0.5).foregroundStyle(.secondary)
    }
    .frame(maxWidth: .infinity)
    .padding(.vertical, 8)
    .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.primary.opacity(0.06)))
  }
}

struct SessionRow: View {
  let session: ServiceSession

  private var agent: (String, String) {
    switch session.agentType {
    case "cli": return ("terminal", "CLI")
    case "vscode": return ("chevron.left.forwardslash.chevron.right", "VS Code")
    default: return ("cloud", "Cloud")
    }
  }

  private var tone: Color {
    switch session.status {
    case "WORKING", "STARTING": return .blue
    case "WAITING_FOR_APPROVAL": return .orange
    case "FAILED": return .red
    case "COMPLETED": return .green
    default: return .secondary
    }
  }

  var body: some View {
    HStack(spacing: 10) {
      Image(systemName: agent.0)
        .font(.system(size: 11, weight: .semibold))
        .frame(width: 24, height: 24)
        .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(tone.opacity(0.15)))
        .foregroundStyle(tone)
      VStack(alignment: .leading, spacing: 1) {
        Text(session.repoName ?? "Unknown repo").font(.system(size: 13, weight: .medium)).lineLimit(1).truncationMode(.middle)
        Text("#\(session.ref) · \(agent.1)").font(.system(size: 11)).foregroundStyle(.secondary).monospacedDigit()
      }
      Spacer(minLength: 6)
      Text(session.status.replacingOccurrences(of: "_", with: " ").capitalized)
        .font(.system(size: 10, weight: .semibold))
        .padding(.horizontal, 7).padding(.vertical, 3)
        .background(Capsule().fill(tone.opacity(0.14)))
        .foregroundStyle(tone)
        .lineLimit(1)
    }
    .padding(.vertical, 6)
  }
}

struct Disclosure: View {
  let title: String
  @Binding var isOpen: Bool

  init(_ title: String, isOpen: Binding<Bool>) {
    self.title = title
    self._isOpen = isOpen
  }

  var body: some View {
    Button { isOpen.toggle() } label: {
      HStack(spacing: 8) {
        Image(systemName: "chevron.right")
          .font(.system(size: 11, weight: .semibold))
          .rotationEffect(.degrees(isOpen ? 90 : 0))
          .animation(.easeInOut(duration: 0.2), value: isOpen)
        Text(title).font(.system(size: 13, weight: .semibold))
        Spacer()
      }
      .foregroundStyle(.secondary)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}

struct FooterButton: View {
  let title: String
  let icon: String
  let action: () -> Void

  init(_ title: String, icon: String, action: @escaping () -> Void) {
    self.title = title
    self.icon = icon
    self.action = action
  }

  var body: some View {
    Button(action: action) {
      Label(title, systemImage: icon)
        .font(.system(size: 13, weight: .medium))
        .frame(maxWidth: .infinity, minHeight: 34)
    }
    .buttonStyle(FooterButtonStyle())
  }
}

struct FooterButtonStyle: ButtonStyle {
  @State private var hovering = false

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .foregroundStyle(.primary)
      .background(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .fill(configuration.isPressed ? Color(white: 0.9) : hovering ? Color(white: 0.985) : Color.white)
          .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color.black.opacity(0.07)))
      )
      .scaleEffect(configuration.isPressed ? 0.98 : 1)
      .animation(.spring(response: 0.25, dampingFraction: 0.7), value: configuration.isPressed)
      .onHover { hovering = $0 }
      .contentShape(Rectangle())
  }
}
