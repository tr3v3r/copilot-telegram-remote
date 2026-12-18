import { z } from 'zod'

/** Hook events registered in ~/.copilot/hooks (shared by Copilot CLI and the VS Code Copilot harness). */
export const HOOK_EVENTS = [
  'sessionStart',
  'sessionEnd',
  'userPromptSubmitted',
  'permissionRequest',
  'preToolUse',
  'postToolUse',
  'postToolUseFailure',
  'agentStop',
  'errorOccurred',
  'notification',
  'subagentStart',
  'subagentStop',
] as const

export type HookEvent = (typeof HOOK_EVENTS)[number]

export const hookRequestSchema = z.object({
  event: z.enum(HOOK_EVENTS),
  surface: z.enum(['cli', 'vscode', 'unknown']),
  agentPid: z.number().int().positive().nullable(),
  /** Set when the Copilot process was started from Telegram (CTR_LAUNCH_ID in its environment). */
  launchId: z.string().max(64).nullish(),
  payload: z.record(z.unknown()),
})

export type HookRequest = z.infer<typeof hookRequestSchema>

export interface HookResponse {
  output: Record<string, unknown>
  ackId?: string
}

export const hookAckSchema = z.object({ ackId: z.string().min(1).max(64) })

export const heartbeatSchema = z.object({
  instanceId: z.string().min(1).max(100),
  version: z.string().max(40),
  workspaceFolders: z.array(z.string().max(1024)).max(50),
  focused: z.boolean(),
  unfocusedForSec: z.number().nonnegative().nullable(),
  autoAwayAfterMin: z.number().int().nonnegative(),
})

export type Heartbeat = z.infer<typeof heartbeatSchema>

export const modeRequestSchema = z.object({
  mode: z.enum(['present', 'away']),
  source: z.string().max(60),
})

export interface ExtensionCommand {
  id: string
  type: 'chatOpen' | 'notify'
  text: string
  sessionId: string | null
}

export const commandResultSchema = z.object({
  id: z.string().min(1).max(64),
  ok: z.boolean(),
  message: z.string().max(2000),
})
