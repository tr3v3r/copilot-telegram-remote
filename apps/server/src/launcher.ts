import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { CONFIG_KEYS, newId, TERMINAL_STATUSES, truncate, type AppConfig, type LaunchResult, type Logger, type Session } from '@ctr/core'
import { transcriptPathFor } from '@ctr/adapter-cli'
import type { SessionRegistry } from '@ctr/session-registry'

const START_WAIT_MS = 30_000
const STDERR_TAIL = 2000
const EXTRA_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local', 'bin'), join(homedir(), '.npm-global', 'bin'), join(homedir(), 'bin')]

interface Launch {
  id: string
  repoPath: string
  child: ChildProcess
  sessionId: string | null
  stderr: string
  interrupted: boolean
}

const isExecutable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export function pidAlive(pid: number | null): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Starts headless Copilot CLI sessions (`copilot -p`) on behalf of Telegram. The child carries CTR_LAUNCH_ID,
 * which the hook bridge forwards, so its hook events mark the session as remote: approvals and end-of-turn holds
 * then go to Telegram regardless of the remote mode, and an agentStop hold keeps the process alive for follow-ups.
 */
export class Launcher {
  private readonly launches = new Map<string, Launch>()
  private readonly log: Logger
  private bin: string | null = null

  constructor(
    private readonly registry: SessionRegistry,
    private readonly config: AppConfig,
    logger: Logger,
  ) {
    this.log = logger.child({ component: 'launcher' })
  }

  /** An ended CLI session whose process is gone can be continued with `copilot --resume`. */
  canResume(s: Session): boolean {
    return s.agentType === 'cli' && !this.running(s.id) && !pidAlive(s.agentPid) && existsSync(dirname(transcriptPathFor(s.id)))
  }

  running(sessionId: string): boolean {
    return [...this.launches.values()].some((l) => l.sessionId === sessionId)
  }

  /** Interrupts a session this service started (SIGINT, like Ctrl+C). */
  interrupt(sessionId: string): boolean {
    const launch = [...this.launches.values()].find((l) => l.sessionId === sessionId)
    if (!launch) return false
    launch.interrupted = true
    return launch.child.kill('SIGINT')
  }

  async start(input: { repoPath: string; text: string; resume?: Session }): Promise<LaunchResult> {
    const { repoPath, resume } = input
    const text = input.text.trim()
    if (!this.config.REMOTE_LAUNCH) return { ok: false, outcome: 'unsupported', message: 'Starting sessions from Telegram is disabled (REMOTE_LAUNCH=false).' }
    if (!text || text.length > 4000) return { ok: false, outcome: 'failed', message: 'Instruction must be 1–4000 characters.' }
    if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) return { ok: false, outcome: 'failed', message: `Project folder not found: ${repoPath}` }
    if ([...this.launches.values()].some((l) => l.repoPath === repoPath && !l.sessionId)) {
      return { ok: false, outcome: 'failed', message: 'A session is already starting in this project; wait for it to show up.' }
    }
    const bin = this.copilotBin()
    if (!bin) return { ok: false, outcome: 'failed', message: 'Copilot CLI not found. Install it (npm i -g @github/copilot) or set COPILOT_BIN in the service settings.' }

    const id = newId()
    const args = [...(resume ? ['--resume', resume.id] : []), '-p', text]
    const env: NodeJS.ProcessEnv = { ...process.env, CTR_LAUNCH_ID: id, PATH: this.childPath(bin) }
    // The service's own settings (bot token, shared secret, GITHUB_TOKEN for the cloud poller) stay out of the agent's shell.
    for (const key of CONFIG_KEYS) delete env[key]
    let child: ChildProcess
    try {
      child = spawn(bin, args, { cwd: repoPath, env, stdio: ['ignore', 'ignore', 'pipe'], detached: true })
    } catch (err) {
      return { ok: false, outcome: 'failed', message: `Could not start Copilot CLI: ${(err as Error).message}` }
    }
    const launch: Launch = { id, repoPath, child, sessionId: null, stderr: '', interrupted: false }
    this.launches.set(id, launch)
    child.stderr?.on('data', (chunk: Buffer) => {
      launch.stderr = (launch.stderr + chunk.toString('utf8')).slice(-STDERR_TAIL)
    })
    child.unref()
    this.log.info({ launchId: id, repoPath, resume: resume?.id ?? null, pid: child.pid }, 'starting headless Copilot CLI session')

    return new Promise<LaunchResult>((resolve) => {
      let settled = false
      const finish = (r: LaunchResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.registry.off('session', onSession)
        resolve(r)
      }
      const onSession = (s: Session) => {
        if (s.meta.launchId !== id) return
        launch.sessionId = s.id
        this.registry.addActivity(s.id, 'remote', `${resume ? 'Resumed' : 'Started'} from Telegram: ${truncate(text, 200)}`)
        finish({ ok: true, outcome: 'delivered', session: s, message: `${resume ? 'Resumed' : 'Started'} #${s.ref} in ${s.repoName ?? repoPath} (Copilot CLI, headless). Approvals and the end of each turn come here.` })
      }
      const timer = setTimeout(() => {
        finish({ ok: true, outcome: 'queued', message: 'Copilot CLI is starting; the session shows up here once its first hook fires.' })
      }, START_WAIT_MS)
      this.registry.on('session', onSession)
      child.once('error', (err) => {
        this.launches.delete(id)
        finish({ ok: false, outcome: 'failed', message: `Could not start Copilot CLI: ${err.message}` })
      })
      child.once('exit', (code, signal) => {
        this.launches.delete(id)
        const detail = launch.stderr.trim() ? `: ${truncate(launch.stderr.trim(), 600)}` : ''
        this.log.info({ launchId: id, code, signal, sessionId: launch.sessionId }, 'headless Copilot CLI session exited')
        if (!launch.sessionId) {
          return finish({ ok: false, outcome: 'failed', message: `Copilot CLI exited before the session started (code ${code ?? signal})${detail}` })
        }
        const s = this.registry.getSession(launch.sessionId)
        if (!s || s.meta.launchId !== id) return
        if (code && !signal && !launch.interrupted && !TERMINAL_STATUSES.has(s.status)) {
          this.registry.addActivity(s.id, 'error', `Copilot CLI exited with code ${code}${detail}`)
          this.registry.updateSession(s.id, { status: 'FAILED', pendingInteractionId: null, errorDetails: `Copilot CLI exited with code ${code}${detail}` })
        } else if (!TERMINAL_STATUSES.has(s.status) && s.status !== 'DISCONNECTED') {
          this.registry.updateSession(s.id, { status: signal || launch.interrupted ? 'STOPPED' : 'COMPLETED', pendingInteractionId: null })
        }
      })
    })
  }

  private childPath(bin: string): string {
    const dirs = [dirname(bin), ...(process.env.PATH ?? '').split(delimiter), ...EXTRA_BIN_DIRS, dirname(process.execPath)]
    return [...new Set(dirs.filter(Boolean))].join(delimiter)
  }

  private copilotBin(): string | null {
    if (this.bin && isExecutable(this.bin)) return this.bin
    const configured = this.config.COPILOT_BIN
    if (configured) return (this.bin = isExecutable(configured) ? configured : null)
    for (const dir of [...(process.env.PATH ?? '').split(delimiter), ...EXTRA_BIN_DIRS]) {
      const candidate = dir && join(dir, 'copilot')
      if (candidate && isExecutable(candidate)) return (this.bin = candidate)
    }
    // launchd has a minimal PATH; the login shell knows where version managers put it.
    try {
      const found = execFileSync('/bin/zsh', ['-lc', 'command -v copilot'], { encoding: 'utf8', timeout: 5000 }).trim().split('\n').pop()
      if (found && isExecutable(found)) return (this.bin = found)
    } catch {
      // not found
    }
    return null
  }

  shutdown(): void {
    this.launches.clear()
  }
}
