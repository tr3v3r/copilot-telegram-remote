import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface HookInstallOptions {
  nodePath: string
  hookScript: string
  ctrHome: string
  approvalTimeoutSec: number
  questionTimeoutSec: number
  idleHoldSec: number
}

export const HOOK_FILE_NAME = 'copilot-telegram-remote.json'

export function copilotHooksDir(): string {
  return join(process.env.COPILOT_HOME ?? join(homedir(), '.copilot'), 'hooks')
}

export function hookFilePath(): string {
  return join(copilotHooksDir(), HOOK_FILE_NAME)
}

/**
 * Builds a user-level hook file. It is read by Copilot CLI and by the VS Code Copilot harness.
 * Long-running hooks get a timeout slightly above the server-side limit; hook timeouts are fail-open.
 */
export function buildHookConfig(o: HookInstallOptions): Record<string, unknown> {
  const entry = (event: string, timeoutSec: number, matcher?: string) => ({
    type: 'command',
    ...(matcher ? { matcher } : {}),
    exec: o.nodePath,
    args: [o.hookScript, event],
    env: { CTR_HOME: o.ctrHome },
    timeoutSec,
  })
  return {
    version: 1,
    hooks: {
      sessionStart: [entry('sessionStart', 10)],
      sessionEnd: [entry('sessionEnd', 10)],
      userPromptSubmitted: [entry('userPromptSubmitted', 10)],
      permissionRequest: [entry('permissionRequest', o.approvalTimeoutSec + 60)],
      preToolUse: [entry('preToolUse', o.questionTimeoutSec + 60, 'ask_user')],
      postToolUse: [entry('postToolUse', 15)],
      postToolUseFailure: [entry('postToolUseFailure', 15)],
      agentStop: [entry('agentStop', o.idleHoldSec + 60)],
      errorOccurred: [entry('errorOccurred', 10)],
      notification: [entry('notification', 10)],
      subagentStart: [entry('subagentStart', 10)],
      subagentStop: [entry('subagentStop', 10)],
    },
  }
}

export function installHooks(o: HookInstallOptions): string {
  const dir = copilotHooksDir()
  mkdirSync(dir, { recursive: true })
  const file = hookFilePath()
  writeFileSync(file, `${JSON.stringify(buildHookConfig(o), null, 2)}\n`, { mode: 0o644 })
  return file
}

export function uninstallHooks(): boolean {
  const file = hookFilePath()
  if (!existsSync(file)) return false
  rmSync(file)
  return true
}

export function readInstalledHooks(): Record<string, unknown> | null {
  const file = hookFilePath()
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}
