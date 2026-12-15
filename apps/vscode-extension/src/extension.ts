import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as vscode from 'vscode'

/**
 * Copilot activity in VS Code is observed through the shared Copilot hooks (~/.copilot/hooks),
 * which the service installs. This extension adds what hooks cannot: window presence (optional
 * auto away mode), liveness of the window, a status bar, and an opt-in experimental command
 * that types text into the active chat panel. VS Code exposes no public API to read or control
 * another extension's existing chat session, so that command cannot target a specific session.
 */

const HEARTBEAT_MS = 15_000
const instanceId = randomUUID()
let unfocusedSince: number | null = null
let status: vscode.StatusBarItem
let online = false
let mode: 'present' | 'away' | 'unknown' = 'unknown'
let pending = 0
let disposed = false
let output: vscode.OutputChannel

function cfg() {
  return vscode.workspace.getConfiguration('copilotTelegramRemote')
}

function serverUrl(): string {
  const url = cfg().get<string>('serverUrl', 'http://127.0.0.1:7391')
  const host = new URL(url).hostname
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) throw new Error('serverUrl must be a loopback address')
  return url.replace(/\/$/, '')
}

function secret(): string | null {
  const file = cfg().get<string>('envFile') || join(homedir(), 'Library', 'Application Support', 'copilot-telegram-remote', '.env')
  if (!existsSync(file)) return null
  const m = /^\s*CTR_SHARED_SECRET\s*=\s*['"]?([^'"\n]+)['"]?\s*$/m.exec(readFileSync(file, 'utf8'))
  return m?.[1] ?? null
}

async function api<T>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 10_000): Promise<T> {
  const token = secret()
  if (!token) throw new Error('Service not configured (no CTR_SHARED_SECRET). Run `npm run setup`.')
  const res = await fetch(`${serverUrl()}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as T
}

function render(): void {
  if (!online) {
    status.text = '$(debug-disconnect) Copilot Remote'
    status.tooltip = 'Copilot Telegram Remote service is not reachable'
    status.backgroundColor = undefined
    return
  }
  status.text = `${mode === 'away' ? '$(broadcast)' : '$(device-desktop)'} Remote: ${mode}${pending ? ` · ${pending} pending` : ''}`
  status.tooltip = mode === 'away' ? 'Approvals and questions are routed to Telegram. Click to switch.' : 'You answer prompts here; Telegram monitors. Click to switch.'
  status.backgroundColor = pending ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined
}

async function heartbeat(): Promise<void> {
  try {
    const r = await api<{ remoteMode: 'present' | 'away'; pendingInteractions: number }>('POST', '/v1/extension/heartbeat', {
      instanceId,
      version: '0.1.0',
      workspaceFolders: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
      focused: vscode.window.state.focused,
      unfocusedForSec: unfocusedSince ? Math.round((Date.now() - unfocusedSince) / 1000) : null,
      autoAwayAfterMin: Math.max(0, Math.floor(cfg().get<number>('autoAwayAfterMinutes', 0))),
    })
    online = true
    mode = r.remoteMode
    pending = r.pendingInteractions
  } catch (err) {
    if (online) output.appendLine(`[heartbeat] ${(err as Error).message}`)
    online = false
  }
  render()
}

interface Command {
  id: string
  type: 'chatOpen' | 'notify'
  text: string
  sessionId: string | null
}

async function runCommand(cmd: Command): Promise<{ ok: boolean; message: string }> {
  if (cmd.type === 'notify') {
    void vscode.window.showInformationMessage(`Copilot Remote: ${cmd.text}`)
    return { ok: true, message: 'Shown in VS Code' }
  }
  if (!cfg().get<boolean>('allowChatSubmit', false)) {
    return { ok: false, message: 'Disabled: enable "copilotTelegramRemote.allowChatSubmit" in VS Code settings to allow this experimental command.' }
  }
  try {
    await vscode.commands.executeCommand('workbench.action.chat.open', { query: cmd.text, isPartialQuery: false, mode: 'agent' })
    output.appendLine(`[chat] submitted text from Telegram (${cmd.text.length} chars)`)
    return { ok: true, message: 'Submitted to the active VS Code chat panel. VS Code cannot confirm this is the same conversation as the session shown in Telegram.' }
  } catch (err) {
    return { ok: false, message: `VS Code rejected the chat command: ${(err as Error).message}` }
  }
}

async function pollLoop(): Promise<void> {
  while (!disposed) {
    try {
      const r = await api<{ commands: Command[] }>('GET', `/v1/extension/commands?instanceId=${encodeURIComponent(instanceId)}`, undefined, 35_000)
      for (const cmd of r.commands) {
        const result = await runCommand(cmd)
        await api('POST', '/v1/extension/command-result', { id: cmd.id, ...result }).catch(() => undefined)
      }
    } catch {
      await new Promise((r) => setTimeout(r, 5000))
    }
  }
}

async function toggleMode(): Promise<void> {
  const next = mode === 'away' ? 'present' : 'away'
  try {
    const r = await api<{ remoteMode: 'present' | 'away' }>('POST', '/v1/mode', { mode: next, source: 'vscode (manual)' })
    mode = r.remoteMode
    render()
    void vscode.window.showInformationMessage(`Copilot Remote: ${mode} mode`)
  } catch (err) {
    void vscode.window.showErrorMessage(`Copilot Remote: ${(err as Error).message}`)
  }
}

async function showStatus(): Promise<void> {
  try {
    const r = await api<{ health: Record<string, unknown>; sessions: { ref: number; repoName: string | null; agentType: string; status: string }[] }>('GET', '/v1/status')
    output.clear()
    output.appendLine(JSON.stringify(r.health, null, 2))
    for (const s of r.sessions) output.appendLine(`#${s.ref} ${s.repoName ?? '?'} [${s.agentType}] ${s.status}`)
    output.show(true)
  } catch (err) {
    void vscode.window.showErrorMessage(`Copilot Remote: ${(err as Error).message}`)
  }
}

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('Copilot Telegram Remote')
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
  status.command = 'copilotTelegramRemote.toggleMode'
  status.show()
  unfocusedSince = vscode.window.state.focused ? null : Date.now()
  render()

  context.subscriptions.push(
    output,
    status,
    vscode.window.onDidChangeWindowState((s) => {
      unfocusedSince = s.focused ? null : (unfocusedSince ?? Date.now())
      void heartbeat()
    }),
    vscode.commands.registerCommand('copilotTelegramRemote.toggleMode', toggleMode),
    vscode.commands.registerCommand('copilotTelegramRemote.showStatus', showStatus),
    vscode.commands.registerCommand('copilotTelegramRemote.testNotification', async () => {
      try {
        const r = await api<{ sent: number }>('POST', '/v1/notify/test', {}, 20_000)
        void vscode.window.showInformationMessage(`Copilot Remote: test notification sent to ${r.sent} chat(s)`)
      } catch (err) {
        void vscode.window.showErrorMessage(`Copilot Remote: ${(err as Error).message}`)
      }
    }),
  )
  const timer = setInterval(() => void heartbeat(), HEARTBEAT_MS)
  context.subscriptions.push({ dispose: () => clearInterval(timer) })
  void heartbeat()
  void pollLoop()
}

export function deactivate(): void {
  disposed = true
}
