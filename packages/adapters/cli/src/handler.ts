import { existsSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  buildDangerMatcher,
  newId,
  TERMINAL_STATUSES,
  truncate,
  type AppConfig,
  type HookRequest,
  type HookResponse,
  type InteractionResponse,
  type Logger,
  type QueuedPrompt,
  type RemoteMode,
  type Session,
  type SessionStatus,
} from '@ctr/core'
import type { SessionRegistry } from '@ctr/session-registry'
import { readLastAssistantMessage, readTranscriptPhase, transcriptPathFor } from './transcript.js'

type Payload = Record<string, unknown>

const ACK_TIMEOUT_MS = 10_000
/** Hooks and transcript must both be quiet this long before the transcript overrides the hook-derived status. */
const TRANSCRIPT_GRACE_MS = 30_000
const IDLE_RECONCILABLE: ReadonlySet<SessionStatus> = new Set(['STARTING', 'WORKING', 'WAITING_FOR_APPROVAL'])
const BLOCK_STREAK_WARN = 7
const STOP_CONTEXT =
  'IMPORTANT: The user has asked (remotely, via Telegram) for you to STOP now. Do not start new work or call further tools. End your turn with a short summary of the current state.'

const s = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)

function obj(v: unknown): Payload {
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v) as unknown
      return parsed && typeof parsed === 'object' ? (parsed as Payload) : {}
    } catch {
      return {}
    }
  }
  return v && typeof v === 'object' ? (v as Payload) : {}
}

const gitRootCache = new Map<string, string | null>()
function gitRoot(cwd: string | null): string | null {
  if (!cwd) return null
  if (gitRootCache.has(cwd)) return gitRootCache.get(cwd) ?? null
  let dir = resolve(cwd)
  let found: string | null = null
  for (let i = 0; i < 40; i++) {
    if (existsSync(join(dir, '.git'))) {
      found = dir
      break
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  gitRootCache.set(cwd, found)
  return found
}

interface PendingAck {
  sessionId: string
  interactionId?: string
  promptIds?: string[]
  via: string
  timer: NodeJS.Timeout
}

export interface HookHandlerOptions {
  registry: SessionRegistry
  config: AppConfig
  logger: Logger
  getRemoteMode: () => RemoteMode
  /** Away-mode "allow all": auto-approve non-dangerous tool calls instead of asking in Telegram. */
  getAllowAll: () => boolean
}

/**
 * Server side of the Copilot hook bridge. Every decision returned here is a documented hook output:
 * permissionRequest → behavior allow/deny(+interrupt), agentStop → decision block + reason,
 * postToolUse → additionalContext, preToolUse(ask_user) → deny + reason (experimental answer channel).
 */
export class HookHandler {
  private readonly registry: SessionRegistry
  private readonly config: AppConfig
  private readonly log: Logger
  private readonly getRemoteMode: () => RemoteMode
  private readonly getAllowAll: () => boolean
  private readonly isDangerous: (text: string) => boolean
  private readonly acks = new Map<string, PendingAck>()
  private readonly awaitingExecution = new Map<string, string>()
  private readonly blockStreak = new Map<string, number>()
  lastEventAt: number | null = null

  constructor(o: HookHandlerOptions) {
    this.registry = o.registry
    this.config = o.config
    this.log = o.logger.child({ component: 'hooks' })
    this.getRemoteMode = o.getRemoteMode
    this.getAllowAll = o.getAllowAll
    this.isDangerous = buildDangerMatcher(o.config.DANGEROUS_COMMAND_PATTERNS)
  }

  async handle(req: HookRequest, signal: AbortSignal): Promise<HookResponse> {
    this.lastEventAt = Date.now()
    const p = req.payload
    const sessionId = s(p.sessionId) ?? s(p.session_id)
    if (!sessionId) return { output: {} }
    this.log.debug({ event: req.event, sessionId, surface: req.surface }, 'hook event')

    // Subagents fire hooks under their own ID; their first events name the parent chat, later tool events don't.
    if (req.event === 'subagentStart' || req.event === 'subagentStop') return this.onSubagentLifecycle(sessionId, req)
    const declaredParent = s(p.parentAgentId) ?? s(p.parent_agent_id)
    if (declaredParent && declaredParent !== sessionId) this.registry.setAlias(sessionId, declaredParent, s(p.agentName) ?? s(p.agentType) ?? s(p.agent_type))
    const parentId = this.registry.aliasParent(sessionId)
    if (parentId) return this.onSubagentEvent(this.ensure(parentId, req), sessionId, req, signal)

    const session = this.ensure(sessionId, req)

    switch (req.event) {
      case 'sessionStart':
        return this.onSessionStart(session, p)
      case 'userPromptSubmitted':
        return this.onPrompt(session, p)
      case 'permissionRequest':
        return this.onPermission(session, p, signal)
      case 'preToolUse':
        return this.onPreToolUse(session, p, signal)
      case 'postToolUse':
      case 'postToolUseFailure':
        return this.onPostToolUse(session, p, req.event === 'postToolUseFailure')
      case 'agentStop':
        return this.onAgentStop(session, p, signal)
      case 'sessionEnd':
        return this.onSessionEnd(session, p)
      case 'errorOccurred':
        return this.onError(session, p)
      case 'notification':
        return this.onNotification(session, p)
      default:
        return { output: {} }
    }
  }

  /** Called when the hook process confirms it printed the decision. */
  ack(ackId: string): boolean {
    const pending = this.acks.get(ackId)
    if (!pending) return false
    this.acks.delete(ackId)
    clearTimeout(pending.timer)
    this.finalizeDelivery(pending, true)
    return true
  }

  /** Called when the hook connection closed before the response could be written. */
  abandon(ackId: string): void {
    const pending = this.acks.get(ackId)
    if (!pending) return
    this.acks.delete(ackId)
    clearTimeout(pending.timer)
    if (pending.promptIds) this.registry.releasePrompts(pending.promptIds)
    if (pending.interactionId) {
      this.registry.updateInteraction(pending.interactionId, {
        state: 'failed',
        deliveryNote: 'Not delivered: the hook process was gone before the answer could be handed over.',
      })
    }
  }

  /**
   * Marks sessions whose host process is gone as DISCONNECTED, and reconciles the rest with their transcript:
   * a VS Code chat shares one long-lived host process, and stopping or closing it fires no hook.
   */
  checkLiveness(): void {
    for (const session of this.registry.listSessions({ activeOnly: true, limit: 200 })) {
      if (session.agentType === 'cloud' || session.status === 'DISCONNECTED') continue
      if (session.agentPid) {
        try {
          process.kill(session.agentPid, 0)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ESRCH') {
            this.registry.addActivity(session.id, 'disconnected', `Host process ${session.agentPid} exited without sessionEnd`)
            this.registry.cancelQueuedPrompts(session.id, 'session disconnected')
            this.registry.updateSession(session.id, { status: 'DISCONNECTED', adapterStatus: 'disconnected', pendingInteractionId: null })
            continue
          }
        }
      }
      this.reconcileWithTranscript(session)
    }
  }

  private reconcileWithTranscript(session: Session): void {
    // A hook is holding the session (approval, question, idle hold): the hook flow owns its status.
    if (session.pendingInteractionId) return
    const now = Date.now()
    if (now - session.lastActivityAt < TRANSCRIPT_GRACE_MS) return
    const state = readTranscriptPhase(s(session.meta.transcriptPath) ?? transcriptPathFor(session.id))
    if (!state || state.phase === 'running' || now - state.at < TRANSCRIPT_GRACE_MS) return

    if (state.phase === 'idle') {
      if (!IDLE_RECONCILABLE.has(session.status)) return
      this.registry.addActivity(session.id, 'session', 'Turn ended without an agentStop hook; marked as waiting for input')
      this.registry.updateSession(session.id, { status: 'WAITING_FOR_INPUT' })
      return
    }
    const stopped = state.phase === 'aborted'
    const dropped = this.registry.cancelQueuedPrompts(session.id, stopped ? 'stopped on the Mac' : 'session closed')
    const note = dropped ? ` (${dropped} queued instruction(s) not delivered)` : ''
    this.registry.addActivity(session.id, 'session', stopped ? `Stopped on the Mac${note}` : `Session closed${note}`)
    this.registry.updateSession(session.id, {
      status: stopped ? 'STOPPED' : 'COMPLETED',
      stopRequested: false,
      meta: { endReason: stopped ? 'user_abort' : 'shutdown' },
    })
    this.blockStreak.delete(session.id)
    this.awaitingExecution.delete(session.id)
  }

  // ---------- events ----------

  private onSessionStart(session: Session, p: Payload): HookResponse {
    const source = s(p.source) ?? 'startup'
    const initial = s(p.initialPrompt) ?? s(p.initial_prompt)
    this.blockStreak.delete(session.id)
    this.registry.addActivity(session.id, 'session', `Session ${source}`)
    this.registry.touch(session.id, {
      status: initial ? 'WORKING' : 'STARTING',
      currentTask: initial ? truncate(initial, 1000) : session.currentTask,
      stopRequested: false,
      endedAt: null,
      errorDetails: null,
      startedAt: source === 'resume' ? session.startedAt : Date.now(),
    })
    return { output: {} }
  }

  private onPrompt(session: Session, p: Payload): HookResponse {
    const prompt = s(p.prompt) ?? ''
    this.blockStreak.delete(session.id)
    this.registry.addActivity(session.id, 'prompt', `User prompt: ${truncate(prompt, 300)}`)
    this.registry.touch(session.id, { status: 'WORKING', currentTask: truncate(prompt, 1000), stopRequested: false, errorDetails: null })
    return { output: {} }
  }

  private async onPermission(session: Session, p: Payload, signal: AbortSignal): Promise<HookResponse> {
    const info = this.describeTool(session, p)
    if (info.toolName === 'ask_user') return { output: {} }

    if (session.stopRequested) {
      this.registry.addActivity(session.id, 'stop', `Interrupted before ${info.toolName}`)
      this.registry.touch(session.id, { status: 'STOPPED', stopRequested: false, pendingInteractionId: null })
      return { output: { behavior: 'deny', message: 'Stopped by the user via Telegram remote control.', interrupt: true } }
    }
    if (!this.routedToTelegram(session)) return { output: {} }
    if (this.config.PERMISSION_PASSTHROUGH_TOOLS.includes(info.toolName)) return { output: {} }
    // Sandbox-bypass requests ignore a hook "allow", so they still go through the normal approval flow.
    if (this.getAllowAll() && !info.dangerous && !info.sandboxBypass) {
      this.registry.addActivity(session.id, 'approval', `${info.toolName} allowed (allow all)`)
      return { output: { behavior: 'allow' } }
    }
    if (!info.dangerous && !info.isShell && this.registry.isToolApprovedForSession(session.id, info.toolName)) {
      this.registry.addActivity(session.id, 'approval', `${info.toolName} allowed (approved for session via Telegram)`)
      return { output: { behavior: 'allow' } }
    }

    const interaction = this.registry.createInteraction({
      sessionId: session.id,
      kind: 'permission',
      title: info.title,
      details: info.details,
      toolName: info.toolName,
      dangerous: info.dangerous,
      localOnly: info.sandboxBypass,
    })
    this.registry.addActivity(session.id, 'approval', `Waiting for approval: ${info.title}`)
    this.registry.touch(session.id, { status: 'WAITING_FOR_APPROVAL', pendingInteractionId: interaction.id })

    const response = await this.registry.waitForInteraction(interaction.id, this.config.APPROVAL_TIMEOUT_SEC * 1000, signal)
    if (!response) return this.expire(session.id, interaction.id, signal, 'Mac prompt')

    let output: Record<string, unknown> = {}
    let note: string
    switch (response.type) {
      case 'approve':
        if (response.scope === 'session' && !info.isShell && !info.dangerous) {
          this.registry.approveToolForSession(session.id, info.toolName)
        }
        output = { behavior: 'allow' }
        note = 'Approved'
        break
      case 'deny':
        output = { behavior: 'deny', message: response.reason ?? 'Denied by the user via Telegram remote control.' }
        note = 'Denied'
        break
      case 'stop':
        output = { behavior: 'deny', message: 'Stopped by the user via Telegram remote control.', interrupt: true }
        note = 'Denied and agent interrupted'
        break
      default:
        note = 'Handed back to the Mac prompt'
    }
    this.registry.touch(session.id, {
      status: response.type === 'stop' ? 'STOPPED' : response.type === 'local' ? 'WAITING_FOR_APPROVAL' : 'WORKING',
      pendingInteractionId: null,
      stopRequested: response.type === 'stop' ? false : undefined,
    })
    if (response.type === 'approve') this.awaitingExecution.set(session.id, interaction.id)
    return this.withAck({ output }, { sessionId: session.id, interactionId: interaction.id, via: `permissionRequest: ${note}` })
  }

  private async onPreToolUse(session: Session, p: Payload, signal: AbortSignal): Promise<HookResponse> {
    const toolName = s(p.toolName) ?? s(p.tool_name) ?? ''
    if (toolName !== 'ask_user' && toolName !== 'AskUserQuestion') return { output: {} }
    const q = this.parseQuestion(obj(p.toolArgs ?? p.tool_input))

    if (session.stopRequested) {
      return {
        output: { permissionDecision: 'deny', permissionDecisionReason: `The user asked to stop. ${STOP_CONTEXT}` },
      }
    }

    if (!this.routedToTelegram(session)) {
      this.registry.addActivity(session.id, 'question', `Question (answer on the Mac): ${truncate(q.question, 300)}`)
      this.registry.touch(session.id, { status: 'WAITING_FOR_INPUT', meta: { localQuestion: truncate(q.question, 1500) } })
      return { output: {} }
    }

    const interaction = this.registry.createInteraction({
      sessionId: session.id,
      kind: 'question',
      title: 'Copilot is asking a question',
      details: q.question,
      choices: q.choices,
      allowFreeform: q.allowFreeform,
    })
    this.registry.addActivity(session.id, 'question', `Question: ${truncate(q.question, 300)}`)
    this.registry.touch(session.id, { status: 'WAITING_FOR_INPUT', pendingInteractionId: interaction.id })

    const response = await this.registry.waitForInteraction(interaction.id, this.config.QUESTION_TIMEOUT_SEC * 1000, signal)
    if (!response) return this.expire(session.id, interaction.id, signal, 'question in the Mac UI')

    const answer = response.type === 'answer' || response.type === 'prompt' ? response.text : null
    this.registry.touch(session.id, { status: 'WORKING', pendingInteractionId: null })
    if (response.type === 'local') return this.withAck({ output: {} }, { sessionId: session.id, interactionId: interaction.id, via: 'Handed back to the Mac UI' })
    const reason =
      response.type === 'stop'
        ? `The user asked to stop. ${STOP_CONTEXT}`
        : `The user is away from the computer and answered this question remotely via Telegram (the question UI was skipped). The user's answer is: "${answer ?? ''}". Treat this as the user's answer and continue without asking the same question again.`
    return this.withAck(
      { output: { permissionDecision: 'deny', permissionDecisionReason: reason } },
      { sessionId: session.id, interactionId: interaction.id, via: 'preToolUse(ask_user) deny-with-answer [experimental]' },
    )
  }

  private onPostToolUse(session: Session, p: Payload, failed: boolean): HookResponse {
    const toolName = s(p.toolName) ?? s(p.tool_name) ?? 'tool'
    this.registry.addActivity(session.id, 'tool', `${failed ? '✗' : '✓'} ${toolName}${failed ? `: ${truncate(s(p.error), 200)}` : ''}`)
    const pendingExec = this.awaitingExecution.get(session.id)
    if (pendingExec) {
      this.awaitingExecution.delete(session.id)
      const i = this.registry.getInteraction(pendingExec)
      if (i) this.registry.updateInteraction(i.id, { deliveryNote: `${i.deliveryNote ?? ''}\nExecution: ${toolName} ${failed ? 'failed ✗' : 'completed ✓'}`.trim() })
    }
    this.registry.touch(session.id, { status: 'WORKING' })

    if (session.stopRequested) return { output: { additionalContext: STOP_CONTEXT } }
    const prompts = this.registry.takeQueuedPrompts(session.id)
    if (!prompts.length) return { output: {} }
    return this.withAck(
      { output: { additionalContext: this.formatInstructions(prompts) } },
      { sessionId: session.id, promptIds: prompts.map((x) => x.id), via: 'postToolUse additionalContext (mid-turn)' },
    )
  }

  private async onAgentStop(session: Session, p: Payload, signal: AbortSignal): Promise<HookResponse> {
    const lastResponse = readLastAssistantMessage(p.transcriptPath ?? p.transcript_path)
    if (lastResponse) this.registry.addActivity(session.id, 'response', truncate(lastResponse, 500))

    if (session.stopRequested) {
      this.registry.cancelQueuedPrompts(session.id, 'stop requested')
      this.registry.touch(session.id, { status: 'STOPPED', stopRequested: false, lastResponse: lastResponse ?? session.lastResponse })
      return { output: {} }
    }

    const queued = this.registry.takeQueuedPrompts(session.id)
    if (queued.length) {
      this.registry.touch(session.id, { lastResponse: lastResponse ?? session.lastResponse })
      return this.blockWith(session, queued, 'agentStop block (next turn, same session)')
    }

    this.registry.touch(session.id, { status: 'WAITING_FOR_INPUT', lastResponse: lastResponse ?? session.lastResponse, pendingInteractionId: null })
    if (!this.routedToTelegram(session) || this.config.IDLE_HOLD_SEC === 0) return { output: {} }

    // Away mode (or a session started from Telegram): keep the turn open for a while so a Telegram instruction can continue this same session.
    const idle = this.registry.createInteraction({
      sessionId: session.id,
      kind: 'idle',
      title: 'Turn complete — send the next instruction',
      details: lastResponse ?? '(no response text found)',
      allowFreeform: true,
    })
    this.registry.updateSession(session.id, { pendingInteractionId: idle.id })
    const race = new AbortController()
    const onAbort = () => race.abort()
    signal.addEventListener('abort', onAbort, { once: true })
    const timeout = this.config.IDLE_HOLD_SEC * 1000
    const result = await Promise.race([
      this.registry.waitForPrompt(session.id, timeout, race.signal).then((prompts) => ({ prompts, response: null as InteractionResponse | null })),
      this.registry.waitForInteraction(idle.id, timeout, race.signal).then((response) => ({ prompts: null as QueuedPrompt[] | null, response })),
    ])
    race.abort()
    signal.removeEventListener('abort', onAbort)

    if (result.prompts?.length) {
      this.registry.updateInteraction(idle.id, { state: 'answered', resolvedAt: Date.now(), response: { type: 'prompt', text: result.prompts.map((x) => x.text).join('\n') } })
      return this.blockWith(session, result.prompts, 'agentStop block (next turn, same session)', idle.id)
    }
    const response = result.response
    if (response && (response.type === 'answer' || response.type === 'prompt')) {
      const prompt = this.registry.queuePrompt(session.id, response.text)
      const taken = this.registry.takeQueuedPrompts(session.id).filter((x) => x.id === prompt.id)
      return this.blockWith(session, taken, 'agentStop block (next turn, same session)', idle.id)
    }
    const fresh = this.registry.getSession(session.id)
    if (fresh?.stopRequested) this.registry.updateSession(session.id, { status: 'STOPPED', stopRequested: false })
    this.registry.updateSession(session.id, { pendingInteractionId: null })
    if (response) {
      return this.withAck({ output: {} }, { sessionId: session.id, interactionId: idle.id, via: 'Hold released; the turn ended' })
    }
    this.registry.updateInteraction(idle.id, {
      state: 'expired',
      resolvedAt: Date.now(),
      deliveryNote: signal.aborted
        ? 'Hold ended (hook cancelled on the Mac).'
        : session.meta.remote === true
          ? 'Hold released — the headless session ended. Type in the project topic to resume it.'
          : 'Hold released — the session is now idle at the Mac prompt. New instructions will be queued until the session runs again.',
    })
    return { output: {} }
  }

  private onSessionEnd(session: Session, p: Payload): HookResponse {
    const reason = s(p.reason) ?? 'complete'
    const status: SessionStatus = reason === 'error' || reason === 'timeout' ? 'FAILED' : reason === 'abort' ? 'STOPPED' : 'COMPLETED'
    const dropped = this.registry.cancelQueuedPrompts(session.id, `session ended (${reason})`)
    this.registry.addActivity(session.id, 'session', `Session ended: ${reason}${dropped ? ` (${dropped} queued instruction(s) not delivered)` : ''}`)
    this.registry.touch(session.id, { status, pendingInteractionId: null, stopRequested: false, meta: { endReason: reason } })
    this.blockStreak.delete(session.id)
    this.awaitingExecution.delete(session.id)
    return { output: {} }
  }

  private onError(session: Session, p: Payload): HookResponse {
    const err = obj(p.error)
    const message = s(err.message) ?? s(p.error) ?? 'Unknown error'
    const context = s(p.errorContext) ?? s(p.error_context) ?? 'system'
    const recoverable = p.recoverable === true
    this.registry.addActivity(session.id, 'error', `${context}: ${truncate(message, 400)}`)
    this.registry.touch(session.id, {
      errorDetails: `${context}${recoverable ? ' (recoverable)' : ''}: ${truncate(message, 1500)}`,
      status: recoverable ? undefined : 'FAILED',
    })
    return { output: {} }
  }

  private onNotification(session: Session, p: Payload): HookResponse {
    const type = s(p.notification_type) ?? 'notification'
    const message = s(p.message) ?? ''
    this.registry.addActivity(session.id, 'notification', `${type}: ${truncate(message, 300)}`)
    if (type === 'permission_prompt' && !session.pendingInteractionId) {
      this.registry.touch(session.id, { status: 'WAITING_FOR_APPROVAL', meta: { localPrompt: truncate(message, 1000) } })
    } else if (type === 'elicitation_dialog' && !session.pendingInteractionId) {
      this.registry.touch(session.id, { status: 'WAITING_FOR_INPUT', meta: { localQuestion: truncate(message, 1000) } })
    }
    return { output: {} }
  }

  // ---------- subagents (shown as part of their parent chat) ----------

  private onSubagentLifecycle(parentId: string, req: HookRequest): HookResponse {
    const p = req.payload
    const agentId = s(p.agentId) ?? s(p.agent_id)
    if (!agentId || agentId === parentId) return { output: {} }
    const parent = this.ensure(this.registry.aliasParent(parentId) ?? parentId, req)
    const name = s(p.agentName) ?? s(p.agentType) ?? 'subagent'
    if (req.event === 'subagentStart') {
      if (this.registry.setAlias(agentId, parent.id, name)) this.registry.addActivity(parent.id, 'subagent', `🤖 Subagent ${name} started`)
    } else {
      this.registry.setAlias(agentId, parent.id, name)
      this.registry.endAlias(agentId)
      this.registry.addActivity(parent.id, 'subagent', `🤖 Subagent ${name} finished${s(p.stopReason) ? ` (${s(p.stopReason)})` : ''}`)
    }
    // Notify listeners so the subagent count on the chat's card updates.
    this.registry.updateSession(parent.id, { lastActivityAt: Date.now() }, { silent: false })
    return { output: {} }
  }

  /**
   * A subagent's own hook event. Approvals and questions are raised on the parent chat; tool events only add activity.
   * Never hold or block a subagent's stop, and never hand it the chat's queued instructions.
   */
  private async onSubagentEvent(parent: Session, agentId: string, req: HookRequest, signal: AbortSignal): Promise<HookResponse> {
    const p = req.payload
    const label = `🤖 ${this.registry.aliasName(agentId) ?? 'subagent'}`
    switch (req.event) {
      case 'permissionRequest':
        return this.onPermission(parent, p, signal)
      case 'preToolUse':
        return this.onPreToolUse(parent, p, signal)
      case 'postToolUse':
      case 'postToolUseFailure': {
        const failed = req.event === 'postToolUseFailure'
        this.registry.addActivity(parent.id, 'tool', `${label}: ${failed ? '✗' : '✓'} ${s(p.toolName) ?? s(p.tool_name) ?? 'tool'}`)
        this.registry.touch(parent.id)
        return parent.stopRequested ? { output: { additionalContext: STOP_CONTEXT } } : { output: {} }
      }
      case 'userPromptSubmitted':
        this.registry.addActivity(parent.id, 'subagent', `${label} task: ${truncate(s(p.prompt) ?? '', 200)}`)
        return { output: {} }
      case 'agentStop':
        this.registry.endAlias(agentId)
        this.registry.addActivity(parent.id, 'subagent', `${label} finished`)
        this.registry.updateSession(parent.id, { lastActivityAt: Date.now() }, { silent: false })
        return { output: {} }
      case 'errorOccurred':
        this.registry.addActivity(parent.id, 'error', `${label}: ${truncate(s(obj(p.error).message) ?? s(p.error) ?? 'error', 300)}`)
        return { output: {} }
      default:
        return { output: {} }
    }
  }

  // ---------- helpers ----------

  /** Sessions started from Telegram run headless: nobody can answer at the Mac, so they always go to Telegram. */
  private routedToTelegram(session: Session): boolean {
    return session.meta.remote === true || this.getRemoteMode() === 'away'
  }

  private ensure(sessionId: string, req: HookRequest): Session {
    const p = req.payload
    const cwd = s(p.cwd)
    const root = gitRoot(cwd) ?? cwd
    const agentType = req.surface === 'vscode' ? 'vscode' : 'cli'
    const { session, created } = this.registry.ensureSession(sessionId, {
      agentType,
      repoPath: root,
      repoName: root ? basename(root) : null,
      agentPid: req.agentPid,
      status: req.event === 'sessionStart' ? 'STARTING' : 'WORKING',
      meta: { remote: Boolean(req.launchId), launchId: req.launchId ?? null },
    })
    if (created) {
      this.registry.addActivity(sessionId, 'session', `Discovered via ${req.event} hook (${agentType})`)
      return session
    }
    const patch: Partial<Session> = { lastActivityAt: Date.now() }
    if (session.adapterStatus !== 'connected') patch.adapterStatus = 'connected'
    if (req.agentPid && req.agentPid !== session.agentPid) patch.agentPid = req.agentPid
    if (req.surface !== 'unknown' && session.agentType !== agentType) patch.agentType = agentType
    const transcriptPath = s(p.transcriptPath) ?? s(p.transcript_path)
    if (transcriptPath && session.meta.transcriptPath !== transcriptPath) patch.meta = { transcriptPath }
    // A session resumed from Telegram, or resumed again on the Mac.
    if ((req.launchId ?? null) !== (session.meta.launchId ?? null)) {
      patch.meta = { ...patch.meta, remote: Boolean(req.launchId), launchId: req.launchId ?? null }
    }
    if (root && !session.repoPath) {
      patch.repoPath = root
      patch.repoName = basename(root)
    }
    if (req.event !== 'sessionEnd' && (session.status === 'DISCONNECTED' || TERMINAL_STATUSES.has(session.status))) {
      patch.status = 'WORKING'
      patch.endedAt = null
    }
    return this.registry.updateSession(sessionId, patch, { silent: patch.status === undefined && Object.keys(patch).length <= 2 })
  }

  private describeTool(session: Session, p: Payload) {
    const toolName = s(p.toolName) ?? s(p.tool_name) ?? 'tool'
    const input = obj(p.toolInput ?? p.tool_input ?? p.toolArgs ?? p.permissionRequest)
    const command = s(input.fullCommandText) ?? s(input.command)
    const path = s(input.path) ?? s(input.fileName) ?? s(input.file_path)
    const url = s(input.url)
    const intention = s(input.intention) ?? s(input.description)
    const isShell = !!command || /^(bash|powershell|shell|Bash)$/.test(toolName)
    let title: string
    let details: string
    let dangerous = false
    if (command) {
      title = `Run shell command (${toolName})`
      details = `${command}${intention ? `\n\n— ${intention}` : ''}`
      dangerous = this.isDangerous(command)
    } else if (path) {
      title = `${toolName}: ${basename(path)}`
      details = path
      const abs = isAbsolute(path) ? path : session.repoPath ? join(session.repoPath, path) : path
      if (session.repoPath && isAbsolute(abs) && !resolve(abs).startsWith(session.repoPath)) {
        dangerous = true
        details += '\n\n⚠️ Outside the repository'
      }
    } else if (url) {
      title = `${toolName}: fetch URL`
      details = url
    } else {
      title = `Use tool: ${toolName}`
      const raw = JSON.stringify(input, null, 1)
      details = raw === '{}' ? '(no arguments)' : raw
      dangerous = this.isDangerous(raw)
    }
    return {
      toolName,
      title,
      details: truncate(details, 1500),
      dangerous,
      isShell,
      sandboxBypass: input.requestSandboxBypass === true,
    }
  }

  private parseQuestion(args: Payload): { question: string; choices: string[]; allowFreeform: boolean } {
    const question = s(args.question) ?? s(args.message) ?? '(question text unavailable)'
    let choices = Array.isArray(args.choices) ? args.choices.filter((c): c is string => typeof c === 'string') : []
    const schema = obj(args.requestedSchema)
    const props = Object.values(obj(schema.properties)).map(obj)
    if (!choices.length && props.length === 1 && Array.isArray(props[0]?.enum)) {
      choices = (props[0]!.enum as unknown[]).filter((c): c is string => typeof c === 'string')
    }
    const allowFreeform = args.allow_freeform !== false && args.allowFreeform !== false
    return { question, choices: choices.slice(0, 8), allowFreeform }
  }

  private formatInstructions(prompts: QueuedPrompt[]): string {
    const body = prompts.map((x) => x.text).join('\n\n')
    return `Additional instructions from the user, sent remotely via Telegram while you were working. Take them into account now:\n\n${body}`
  }

  private blockWith(session: Session, prompts: QueuedPrompt[], via: string, interactionId?: string): HookResponse {
    const streak = (this.blockStreak.get(session.id) ?? 0) + 1
    this.blockStreak.set(session.id, streak)
    if (streak >= BLOCK_STREAK_WARN) {
      this.registry.addActivity(session.id, 'warning', `${streak} consecutive remote continuations: Copilot ends the turn after 8 in a row (runaway guard).`)
    }
    this.registry.touch(session.id, { status: 'WORKING', currentTask: truncate(prompts.map((x) => x.text).join(' / '), 1000), pendingInteractionId: null })
    return this.withAck(
      { output: { decision: 'block', reason: prompts.map((x) => x.text).join('\n\n') } },
      { sessionId: session.id, promptIds: prompts.map((x) => x.id), interactionId, via },
    )
  }

  private expire(sessionId: string, interactionId: string, signal: AbortSignal, fallback: string): HookResponse {
    const note = signal.aborted
      ? `Cancelled on the Mac side (answered locally or the turn was interrupted).`
      : `No remote answer in time — handed back to the ${fallback}.`
    this.registry.updateInteraction(interactionId, { state: 'expired', resolvedAt: Date.now(), deliveryNote: note })
    const current = this.registry.getSession(sessionId)
    if (current?.pendingInteractionId === interactionId) this.registry.updateSession(sessionId, { pendingInteractionId: null })
    return { output: {} }
  }

  private withAck(res: HookResponse, pending: Omit<PendingAck, 'timer'>): HookResponse {
    const ackId = newId()
    const timer = setTimeout(() => {
      if (!this.acks.has(ackId)) return
      this.acks.delete(ackId)
      this.finalizeDelivery({ ...pending, timer }, false)
    }, ACK_TIMEOUT_MS)
    this.acks.set(ackId, { ...pending, timer })
    return { ...res, ackId }
  }

  private finalizeDelivery(pending: PendingAck, confirmed: boolean): void {
    const suffix = confirmed ? '' : ' (hook did not confirm; delivery unverified)'
    if (pending.promptIds?.length) this.registry.markPrompts(pending.promptIds, 'delivered', `${pending.via}${suffix}`)
    if (pending.interactionId) {
      const i = this.registry.getInteraction(pending.interactionId)
      if (i) {
        this.registry.updateInteraction(i.id, {
          state: confirmed ? 'delivered' : i.state,
          deliveryNote: `${pending.via}${suffix}`,
        })
      }
    }
    this.log.info({ sessionId: pending.sessionId, via: pending.via, confirmed }, 'hook delivery')
  }

  shutdown(): void {
    for (const [id, p] of this.acks) {
      clearTimeout(p.timer)
      this.acks.delete(id)
    }
  }
}
