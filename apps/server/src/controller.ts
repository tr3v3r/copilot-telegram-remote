import { EventEmitter } from 'node:events'
import {
  TERMINAL_STATUSES,
  type AdapterCapabilities,
  type DeliveryResult,
  type HealthSnapshot,
  type Interaction,
  type InteractionResponse,
  type LaunchResult,
  type QueuedPrompt,
  type RemoteMode,
  type Session,
  type SessionController,
} from '@ctr/core'
import type { HookHandler } from '@ctr/adapter-cli'
import type { CloudPoller } from '@ctr/adapter-cloud'
import type { VscodeBridge } from '@ctr/adapter-vscode'
import type { SessionRegistry } from '@ctr/session-registry'
import type { Launcher } from './launcher.js'

const CONFIRM_WAIT_MS = 6000

const HOOK_CAPS: AdapterCapabilities = {
  monitor: 'supported',
  approve: 'supported',
  answer: 'experimental',
  prompt: 'supported',
  stop: 'supported',
  notes: [
    'Approvals use the permissionRequest hook and require away mode.',
    'Instructions are delivered at the next tool boundary (postToolUse) or as the next turn of the same session (agentStop block). Idle sessions cannot be woken.',
    'Stop interrupts at the next permission check (deny + interrupt).',
    'Question answers are passed by denying ask_user with the answer as the reason (experimental).',
  ],
}

export interface ControllerDeps {
  registry: SessionRegistry
  hooks: HookHandler
  vscode: VscodeBridge
  cloud: CloudPoller | null
  launcher: Launcher
  initialMode: RemoteMode
  initialAllowAll: boolean
  telegramStatus: () => HealthSnapshot['telegram']
}

export class Controller extends EventEmitter<{ mode: [mode: RemoteMode, source: string] }> implements SessionController {
  private readonly startedAt = Date.now()

  constructor(private readonly d: ControllerDeps) {
    super()
    if (!d.registry.getSetting('remoteMode')) d.registry.setSetting('remoteMode', d.initialMode)
    if (!d.registry.getSetting('awayAllowAll')) d.registry.setSetting('awayAllowAll', d.initialAllowAll ? 'on' : 'off')
  }

  capabilities(session: Session): AdapterCapabilities {
    if (session.agentType === 'cloud') {
      const hasPr = Array.isArray(session.meta.artifacts) && (session.meta.artifacts as unknown[]).length > 0
      return {
        monitor: 'supported',
        approve: 'unsupported',
        answer: 'unsupported',
        prompt: hasPr ? 'supported' : 'unsupported',
        stop: 'unsupported',
        notes: ['Monitoring uses the Agent Tasks REST API (public preview).', 'Instructions are posted as @copilot comments on the task pull request.'],
      }
    }
    return { ...HOOK_CAPS, notes: session.agentType === 'vscode' ? [...HOOK_CAPS.notes, 'VS Code uses the same Copilot harness hooks as the CLI.'] : HOOK_CAPS.notes }
  }

  getRemoteMode(): RemoteMode {
    return (this.d.registry.getSetting('remoteMode') as RemoteMode | null) ?? 'present'
  }

  setRemoteMode(mode: RemoteMode, source: string): void {
    if (this.getRemoteMode() === mode) return
    this.d.registry.setSetting('remoteMode', mode)
    this.emit('mode', mode, source)
  }

  getAllowAll(): boolean {
    return this.d.registry.getSetting('awayAllowAll') === 'on'
  }

  setAllowAll(on: boolean): void {
    this.d.registry.setSetting('awayAllowAll', on ? 'on' : 'off')
  }

  health(): HealthSnapshot {
    return {
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      telegram: this.d.telegramStatus(),
      remoteMode: this.getRemoteMode(),
      allowAll: this.getAllowAll(),
      activeSessions: this.d.registry.listSessions({ activeOnly: true, limit: 500 }).length,
      vscodeInstances: this.d.vscode.liveInstances().length,
      cloud: this.d.cloud ? this.d.cloud.status : 'disabled',
      lastHookEventAt: this.d.hooks.lastEventAt,
    }
  }

  async respond(interactionId: string, response: InteractionResponse): Promise<DeliveryResult> {
    const i = this.d.registry.getInteraction(interactionId)
    if (!i) return { ok: false, outcome: 'not_found', message: 'Request not found.' }
    if (i.state !== 'pending') return { ok: false, outcome: 'failed', message: `This request is already ${i.state}.` }
    if (response.type === 'approve' && i.localOnly) {
      return { ok: false, outcome: 'unsupported', message: 'Sandbox-bypass requests can only be approved on the Mac.' }
    }
    if ((response.type === 'answer' || response.type === 'prompt') && !response.text.trim()) {
      return { ok: false, outcome: 'failed', message: 'Empty answer.' }
    }
    if (!this.d.registry.answerInteraction(interactionId, response)) {
      this.d.registry.updateInteraction(interactionId, {
        state: 'expired',
        resolvedAt: Date.now(),
        deliveryNote: 'The agent is no longer waiting (answered on the Mac, timed out, or the turn was interrupted).',
      })
      return { ok: false, outcome: 'failed', message: 'Not delivered: the agent is no longer waiting for this.' }
    }
    const final = await this.waitForInteractionDelivery(interactionId)
    if (final?.state === 'delivered') return { ok: true, outcome: 'delivered', message: 'Delivered to the running session (hook confirmed).' }
    if (final?.state === 'failed') return { ok: false, outcome: 'failed', message: final.deliveryNote ?? 'Delivery failed.' }
    return { ok: true, outcome: 'queued', message: 'Handed to the hook; confirmation still pending.' }
  }

  async sendPrompt(sessionId: string, rawText: string): Promise<DeliveryResult> {
    const text = rawText.trim()
    if (!text || text.length > 4000) return { ok: false, outcome: 'failed', message: 'Instruction must be 1–4000 characters.' }
    const s = this.d.registry.getSession(sessionId)
    if (!s) return { ok: false, outcome: 'not_found', message: 'Session not found.' }
    if (TERMINAL_STATUSES.has(s.status) || s.status === 'DISCONNECTED') {
      return { ok: false, outcome: 'failed', message: `Session #${s.ref} is ${s.status.toLowerCase()}; nothing can be delivered to it.` }
    }
    if (s.agentType === 'cloud') {
      if (!this.d.cloud) return { ok: false, outcome: 'unsupported', message: 'Cloud integration is disabled (no GITHUB_TOKEN).' }
      return this.d.cloud.sendInstruction(s, text)
    }

    const pending = s.pendingInteractionId ? this.d.registry.getInteraction(s.pendingInteractionId) : null
    const holding = this.d.registry.hasPromptWaiter(s.id)
    const prompt = this.d.registry.queuePrompt(s.id, text)
    this.d.registry.addActivity(s.id, 'remote', `Instruction queued from Telegram: ${text.slice(0, 200)}`)

    if (holding) {
      const final = await this.waitForPromptDelivery(prompt.id)
      if (final?.state === 'delivered') return { ok: true, outcome: 'delivered', message: `Delivered to #${s.ref} as the next turn of the same session (hook confirmed).` }
    }
    if (pending?.state === 'pending' && pending.kind !== 'idle') {
      return { ok: true, outcome: 'queued', message: `Queued for #${s.ref}. The agent is waiting for your answer to “${pending.title}”; the instruction is delivered after that.` }
    }
    if (s.status === 'WORKING' || s.status === 'STARTING') {
      return { ok: true, outcome: 'queued', message: `Queued for #${s.ref}. It is delivered at the agent's next tool call or at the end of the current turn; you'll get a confirmation.` }
    }
    const vscodeHint =
      s.agentType === 'vscode' && this.d.vscode.instanceFor(s.repoPath)
        ? ' For VS Code you can also try /vscode_chat (experimental: types into the active chat panel, which may not be this session).'
        : ''
    return {
      ok: true,
      outcome: 'queued',
      message: `Queued for #${s.ref}, but the session is idle at the Mac prompt. No public API can wake an idle Copilot session; the instruction is delivered when the session next runs (use /away so future turns stay open for remote instructions).${vscodeHint}`,
    }
  }

  async startSession(input: { repoPath: string; text: string; resumeSessionId?: string }): Promise<LaunchResult> {
    const old = input.resumeSessionId ? this.d.registry.getSession(input.resumeSessionId) : null
    const resume = old && this.d.launcher.canResume(old) ? old : undefined
    return this.d.launcher.start({ repoPath: input.repoPath, text: input.text, resume })
  }

  async sendToVscodeChat(sessionId: string, text: string): Promise<DeliveryResult> {
    const s = this.d.registry.getSession(sessionId)
    if (!s) return { ok: false, outcome: 'not_found', message: 'Session not found.' }
    if (s.agentType !== 'vscode') return { ok: false, outcome: 'unsupported', message: 'Only for VS Code sessions.' }
    const instance = this.d.vscode.instanceFor(s.repoPath)
    if (!instance) return { ok: false, outcome: 'failed', message: 'No connected VS Code window has this repository open (is the extension installed?).' }
    const r = await this.d.vscode.send(instance.instanceId, 'chatOpen', text, s.id)
    return r.ok
      ? { ok: true, outcome: 'delivered', message: `🧪 ${r.message}` }
      : { ok: false, outcome: 'failed', message: r.message }
  }

  async requestStop(sessionId: string): Promise<DeliveryResult> {
    const s = this.d.registry.getSession(sessionId)
    if (!s) return { ok: false, outcome: 'not_found', message: 'Session not found.' }
    if (s.agentType === 'cloud') {
      return { ok: false, outcome: 'unsupported', message: 'There is no public API to stop a cloud agent task. Use the session page on github.com.' }
    }
    if (TERMINAL_STATUSES.has(s.status) || s.status === 'DISCONNECTED') {
      return { ok: false, outcome: 'failed', message: `Session #${s.ref} is already ${s.status.toLowerCase()}.` }
    }
    this.d.registry.updateSession(s.id, { stopRequested: true })
    const dropped = this.d.registry.cancelQueuedPrompts(s.id, 'stop requested')
    this.d.registry.addActivity(s.id, 'stop', 'Stop requested from Telegram')
    const pending = s.pendingInteractionId ? this.d.registry.getInteraction(s.pendingInteractionId) : null
    if (!pending && s.status === 'WORKING' && this.d.launcher.interrupt(s.id)) {
      return { ok: true, outcome: 'delivered', message: `#${s.ref} was started from Telegram; its Copilot CLI process was interrupted.` }
    }
    if (pending?.state === 'pending' && this.d.registry.hasInteractionWaiter(pending.id)) {
      const r = await this.respond(pending.id, { type: 'stop' })
      if (r.outcome === 'delivered') return { ok: true, outcome: 'delivered', message: `Stop delivered to #${s.ref}: the pending request was denied and the agent interrupted.` }
    }
    if (this.d.registry.releasePromptWaiter(s.id)) {
      return { ok: true, outcome: 'delivered', message: `#${s.ref}: the held turn was released and the session marked stopped.` }
    }
    if (s.status === 'WAITING_FOR_INPUT') {
      this.d.registry.updateSession(s.id, { stopRequested: false, status: 'STOPPED' })
      return { ok: true, outcome: 'delivered', message: `#${s.ref} was already idle — nothing is running.${dropped ? ` ${dropped} queued instruction(s) cancelled.` : ''}` }
    }
    return {
      ok: true,
      outcome: 'queued',
      message: `Stop requested for #${s.ref}. It takes effect at the agent's next permission check (the tool call is denied and the agent interrupted) or at the end of the turn. No public API can interrupt a model call in progress.${dropped ? ` ${dropped} queued instruction(s) cancelled.` : ''}`,
    }
  }

  private waitForInteractionDelivery(id: string): Promise<Interaction | null> {
    return this.waitFor('interaction', id, (i: Interaction) => i.state === 'delivered' || i.state === 'failed', () => this.d.registry.getInteraction(id))
  }

  private waitForPromptDelivery(id: string): Promise<QueuedPrompt | null> {
    return this.waitFor('prompt', id, (p: QueuedPrompt) => p.state !== 'queued', () => this.d.registry.getPrompt(id))
  }

  private waitFor<T extends { id: string }>(event: 'interaction' | 'prompt', id: string, done: (v: T) => boolean, current: () => T | null): Promise<T | null> {
    const now = current()
    if (now && done(now)) return Promise.resolve(now)
    return new Promise((resolve) => {
      const listener = (v: T) => {
        if (v.id !== id || !done(v)) return
        cleanup()
        resolve(v)
      }
      const timer = setTimeout(() => {
        cleanup()
        resolve(current())
      }, CONFIRM_WAIT_MS)
      const cleanup = () => {
        clearTimeout(timer)
        this.d.registry.off(event, listener as never)
      }
      this.d.registry.on(event, listener as never)
    })
  }
}
