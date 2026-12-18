export type AgentType = 'cli' | 'vscode' | 'cloud'

export const AGENT_LABEL: Record<AgentType, string> = {
  cli: 'Copilot CLI',
  vscode: 'VS Code Agent',
  cloud: 'Cloud Agent',
}

export const SESSION_STATUSES = [
  'STARTING',
  'WORKING',
  'WAITING_FOR_INPUT',
  'WAITING_FOR_APPROVAL',
  'COMPLETED',
  'FAILED',
  'STOPPED',
  'DISCONNECTED',
] as const

export type SessionStatus = (typeof SESSION_STATUSES)[number]

export const TERMINAL_STATUSES: ReadonlySet<SessionStatus> = new Set([
  'COMPLETED',
  'FAILED',
  'STOPPED',
])

export type AdapterConnection = 'connected' | 'disconnected' | 'unknown'

export type RemoteMode = 'present' | 'away'

export interface Session {
  id: string
  /** Short numeric alias used in Telegram commands (e.g. /reply 12 ...). */
  ref: number
  agentType: AgentType
  repoName: string | null
  repoPath: string | null
  currentTask: string | null
  status: SessionStatus
  startedAt: number
  lastActivityAt: number
  endedAt: number | null
  lastResponse: string | null
  errorDetails: string | null
  pendingInteractionId: string | null
  adapterStatus: AdapterConnection
  agentPid: number | null
  externalUrl: string | null
  stopRequested: boolean
  meta: Record<string, unknown>
}

export type InteractionKind = 'permission' | 'question' | 'idle'

export type InteractionState =
  | 'pending'
  | 'answered'
  | 'delivered'
  | 'expired'
  | 'cancelled'
  | 'failed'

export type InteractionResponse =
  | { type: 'approve'; scope: 'once' | 'session' }
  | { type: 'deny'; reason?: string }
  | { type: 'answer'; text: string }
  | { type: 'prompt'; text: string }
  | { type: 'local' }
  | { type: 'stop' }

export interface Interaction {
  id: string
  sessionId: string
  kind: InteractionKind
  state: InteractionState
  title: string
  details: string
  toolName: string | null
  choices: string[]
  allowFreeform: boolean
  dangerous: boolean
  /** True when the request cannot be approved remotely (e.g. sandbox bypass). */
  localOnly: boolean
  response: InteractionResponse | null
  createdAt: number
  resolvedAt: number | null
  deliveryNote: string | null
}

export type PromptState = 'queued' | 'delivered' | 'failed' | 'cancelled'

export interface QueuedPrompt {
  id: string
  sessionId: string
  text: string
  state: PromptState
  createdAt: number
  deliveredAt: number | null
  via: string | null
}

export interface ActivityEntry {
  id: number
  sessionId: string
  at: number
  kind: string
  text: string
}

export type Support = 'supported' | 'experimental' | 'unsupported'

export interface AdapterCapabilities {
  monitor: Support
  approve: Support
  answer: Support
  prompt: Support
  stop: Support
  notes: string[]
}

/** Result of an operation routed to an adapter. Never claims delivery unless confirmed. */
export interface DeliveryResult {
  ok: boolean
  /** delivered = the adapter confirmed hand-off to the running session. queued = waiting for a delivery point. */
  outcome: 'delivered' | 'queued' | 'unsupported' | 'failed' | 'not_found'
  message: string
}

export interface LaunchResult extends DeliveryResult {
  /** The new or resumed session, once its first hook arrived. */
  session?: Session
}

/**
 * Implemented by the server. The Telegram layer calls these and never talks to adapters directly.
 */
export interface SessionController {
  capabilities(session: Session): AdapterCapabilities
  respond(interactionId: string, response: InteractionResponse): Promise<DeliveryResult>
  sendPrompt(sessionId: string, text: string): Promise<DeliveryResult>
  requestStop(sessionId: string): Promise<DeliveryResult>
  /** Experimental: types text into the active VS Code chat panel; cannot guarantee it is the same session. */
  sendToVscodeChat(sessionId: string, text: string): Promise<DeliveryResult>
  /**
   * Starts a headless Copilot CLI session (`copilot -p`) in a project folder. With `resumeSessionId`, that
   * ended CLI session is resumed instead when possible. Approvals and end-of-turn holds of such sessions are
   * always routed to Telegram.
   */
  startSession(input: { repoPath: string; text: string; resumeSessionId?: string }): Promise<LaunchResult>
  getRemoteMode(): RemoteMode
  setRemoteMode(mode: RemoteMode, source: string): void
  /** Away mode "allow all": non-dangerous tool calls are auto-approved instead of routed to Telegram. */
  getAllowAll(): boolean
  setAllowAll(on: boolean): void
  health(): HealthSnapshot
}

export interface HealthSnapshot {
  uptimeSec: number
  telegram: 'connected' | 'connecting' | 'error'
  remoteMode: RemoteMode
  allowAll: boolean
  activeSessions: number
  vscodeInstances: number
  cloud: 'disabled' | 'ok' | 'error'
  lastHookEventAt: number | null
}
