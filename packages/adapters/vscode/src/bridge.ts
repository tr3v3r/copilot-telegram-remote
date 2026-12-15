import { newId, type ExtensionCommand, type Heartbeat, type Logger, type RemoteMode } from '@ctr/core'

interface Instance extends Heartbeat {
  lastSeen: number
}

interface PendingCommand {
  command: ExtensionCommand
  instanceId: string
  resolve: (r: { ok: boolean; message: string }) => void
  timer: NodeJS.Timeout
}

export interface VscodeBridgeOptions {
  logger: Logger
  heartbeatTimeoutSec: number
  getRemoteMode: () => RemoteMode
  setRemoteMode: (mode: RemoteMode, source: string) => void
}

/**
 * Server side of the VS Code extension channel. Copilot activity inside VS Code is observed through
 * the shared Copilot hooks; this bridge adds presence (window focus → optional auto away mode),
 * liveness, and an explicitly experimental "submit to the active chat panel" command.
 */
export class VscodeBridge {
  private readonly instances = new Map<string, Instance>()
  private readonly queues = new Map<string, ExtensionCommand[]>()
  private readonly pollers = new Map<string, (cmds: ExtensionCommand[]) => void>()
  private readonly pending = new Map<string, PendingCommand>()
  private autoAway = false
  private readonly log: Logger

  constructor(private readonly o: VscodeBridgeOptions) {
    this.log = o.logger.child({ component: 'vscode' })
  }

  heartbeat(h: Heartbeat): { remoteMode: RemoteMode } {
    const isNew = !this.instances.has(h.instanceId)
    this.instances.set(h.instanceId, { ...h, lastSeen: Date.now() })
    if (isNew) this.log.info({ instanceId: h.instanceId, folders: h.workspaceFolders.length }, 'VS Code window connected')
    this.applyAutoAway(h)
    return { remoteMode: this.o.getRemoteMode() }
  }

  private applyAutoAway(h: Heartbeat): void {
    if (h.autoAwayAfterMin <= 0) return
    const mode = this.o.getRemoteMode()
    if (mode === 'present' && !this.anyFocused() && (h.unfocusedForSec ?? 0) >= h.autoAwayAfterMin * 60) {
      this.autoAway = true
      this.o.setRemoteMode('away', 'vscode (window unfocused)')
    } else if (mode === 'away' && this.autoAway && h.focused) {
      this.autoAway = false
      this.o.setRemoteMode('present', 'vscode (window focused)')
    }
  }

  private anyFocused(): boolean {
    return this.liveInstances().some((i) => i.focused)
  }

  liveInstances(): Instance[] {
    const cutoff = Date.now() - this.o.heartbeatTimeoutSec * 1000
    for (const [id, i] of this.instances) {
      if (i.lastSeen < cutoff) {
        this.instances.delete(id)
        this.log.info({ instanceId: id }, 'VS Code window heartbeat lost')
      }
    }
    return [...this.instances.values()]
  }

  /** Long-poll used by the extension to receive commands. */
  poll(instanceId: string, signal: AbortSignal, waitMs = 25_000): Promise<ExtensionCommand[]> {
    const queued = this.queues.get(instanceId)
    if (queued?.length) {
      this.queues.delete(instanceId)
      return Promise.resolve(queued)
    }
    return new Promise((resolve) => {
      const done = (cmds: ExtensionCommand[]) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        if (this.pollers.get(instanceId) === done) this.pollers.delete(instanceId)
        resolve(cmds)
      }
      const onAbort = () => done([])
      const timer = setTimeout(() => done([]), waitMs)
      signal.addEventListener('abort', onAbort, { once: true })
      this.pollers.get(instanceId)?.([])
      this.pollers.set(instanceId, done)
    })
  }

  /** Finds the window whose workspace contains the repository path. */
  instanceFor(repoPath: string | null): Instance | null {
    const live = this.liveInstances()
    if (repoPath) {
      const match = live.find((i) => i.workspaceFolders.some((f) => repoPath === f || repoPath.startsWith(`${f}/`) || f.startsWith(`${repoPath}/`)))
      if (match) return match
    }
    return null
  }

  send(instanceId: string, type: ExtensionCommand['type'], text: string, sessionId: string | null, timeoutMs = 20_000): Promise<{ ok: boolean; message: string }> {
    const command: ExtensionCommand = { id: newId(), type, text, sessionId }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(command.id)
        resolve({ ok: false, message: 'The VS Code extension did not confirm the command in time.' })
      }, timeoutMs)
      this.pending.set(command.id, { command, instanceId, resolve, timer })
      const poller = this.pollers.get(instanceId)
      if (poller) poller([command])
      else this.queues.set(instanceId, [...(this.queues.get(instanceId) ?? []), command])
    })
  }

  result(id: string, ok: boolean, message: string): boolean {
    const p = this.pending.get(id)
    if (!p) return false
    this.pending.delete(id)
    clearTimeout(p.timer)
    p.resolve({ ok, message })
    return true
  }

  shutdown(): void {
    for (const done of this.pollers.values()) done([])
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.resolve({ ok: false, message: 'Server shutting down' })
    }
    this.pending.clear()
  }
}
