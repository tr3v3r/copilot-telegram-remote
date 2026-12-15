import { truncate, type DeliveryResult, type Logger, type Session, type SessionStatus } from '@ctr/core'
import type { SessionRegistry } from '@ctr/session-registry'

const API = 'https://api.github.com'
const API_VERSION = '2026-03-10'

type TaskState = 'queued' | 'in_progress' | 'completed' | 'failed' | 'idle' | 'waiting_for_user' | 'timed_out' | 'cancelled'

interface Artifact {
  type: 'pull' | 'branch'
  data: { id?: number; head_ref?: string; base_ref?: string }
}

interface Task {
  id: string
  name?: string
  html_url?: string
  state: TaskState
  repository?: { id?: number }
  artifacts?: Artifact[]
  created_at: string
  updated_at?: string
  sessions?: { prompt?: string; error?: { message?: string } }[]
}

const STATE_MAP: Record<TaskState, SessionStatus> = {
  queued: 'STARTING',
  in_progress: 'WORKING',
  waiting_for_user: 'WAITING_FOR_INPUT',
  idle: 'WAITING_FOR_INPUT',
  completed: 'COMPLETED',
  failed: 'FAILED',
  timed_out: 'FAILED',
  cancelled: 'STOPPED',
}

export interface CloudPollerOptions {
  token: string
  registry: SessionRegistry
  logger: Logger
  intervalSec: number
}

/**
 * Monitors Copilot cloud agent tasks via the Agent Tasks REST API (public preview).
 * Instructions are posted as `@copilot` pull-request comments — the documented steering channel.
 * Approvals, question answers and stopping are not available through any public cloud API.
 */
export class CloudPoller {
  status: 'ok' | 'error' = 'ok'
  lastError: string | null = null
  private timer: NodeJS.Timeout | null = null
  private firstPoll = true
  private readonly repoNames = new Map<number, string>()
  private readonly log: Logger

  constructor(private readonly o: CloudPollerOptions) {
    this.log = o.logger.child({ component: 'cloud' })
  }

  start(): void {
    const tick = async () => {
      try {
        await this.poll()
        this.status = 'ok'
        this.lastError = null
      } catch (err) {
        this.status = 'error'
        this.lastError = (err as Error).message
        this.log.warn({ err }, 'cloud agent poll failed')
      }
      this.timer = setTimeout(tick, this.o.intervalSec * 1000 * (this.status === 'error' ? 3 : 1))
    }
    void tick()
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
  }

  private async api<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${API}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${this.o.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': API_VERSION,
        'user-agent': 'copilot-telegram-remote',
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
      signal: AbortSignal.timeout(20_000),
    })
    if (!res.ok) throw new Error(`GitHub API ${res.status} for ${path.split('?')[0]}`)
    return (await res.json()) as T
  }

  async checkAccess(): Promise<string> {
    const r = await this.api<{ tasks: Task[] }>('/agents/tasks?per_page=1')
    return `Agent tasks API reachable (${r.tasks.length ? 'tasks found' : 'no tasks yet'})`
  }

  private async repoName(task: Task): Promise<string | null> {
    const m = task.html_url ? /github\.com\/([^/]+\/[^/]+)\//.exec(task.html_url) : null
    if (m?.[1] && !m[1].startsWith('copilot/')) return m[1]
    const id = task.repository?.id
    if (!id) return null
    if (!this.repoNames.has(id)) {
      const repo = await this.api<{ full_name: string }>(`/repositories/${id}`)
      this.repoNames.set(id, repo.full_name)
    }
    return this.repoNames.get(id) ?? null
  }

  async poll(): Promise<void> {
    const since = new Date(Date.now() - 24 * 3_600_000).toISOString()
    const { tasks } = await this.api<{ tasks: Task[] }>(`/agents/tasks?per_page=50&sort=updated_at&direction=desc&since=${encodeURIComponent(since)}`)
    for (const task of tasks) {
      const id = `cloud-${task.id}`
      const status = STATE_MAP[task.state] ?? 'WORKING'
      const existing = this.o.registry.getSession(id)
      if (!existing && this.firstPoll && (status === 'COMPLETED' || status === 'FAILED' || status === 'STOPPED')) continue
      if (existing && existing.status === status && existing.meta.updatedAt === task.updated_at) continue

      const fullName = await this.repoName(task)
      let detail: Task = task
      try {
        detail = await this.api<Task>(`/agents/tasks/${encodeURIComponent(task.id)}`)
      } catch {
        // keep list data
      }
      const lastSession = detail.sessions?.at(-1)
      const prompt = lastSession?.prompt ?? detail.sessions?.[0]?.prompt ?? task.name ?? null
      const patch: Partial<Session> = {
        status,
        repoName: fullName,
        currentTask: prompt ? truncate(prompt, 1000) : null,
        externalUrl: task.html_url ?? null,
        lastActivityAt: task.updated_at ? Date.parse(task.updated_at) : Date.now(),
        errorDetails: lastSession?.error?.message ?? null,
        adapterStatus: 'connected',
        meta: { updatedAt: task.updated_at, cloudState: task.state, artifacts: task.artifacts ?? [], fullName },
      }
      if (!existing) {
        this.o.registry.ensureSession(id, { agentType: 'cloud', ...patch, startedAt: Date.parse(task.created_at) })
        this.o.registry.addActivity(id, 'cloud', `Cloud task discovered (${task.state})`)
      } else {
        this.o.registry.addActivity(id, 'cloud', `Cloud task state: ${task.state}`)
        this.o.registry.updateSession(id, patch)
      }
    }
    this.firstPoll = false
  }

  async sendInstruction(session: Session, text: string): Promise<DeliveryResult> {
    const fullName = typeof session.meta.fullName === 'string' ? session.meta.fullName : session.repoName
    const artifacts = (session.meta.artifacts as Artifact[] | undefined) ?? []
    const pull = artifacts.find((a) => a.type === 'pull')
    const branch = artifacts.find((a) => a.type === 'branch')
    if (!fullName || (!pull && !branch?.data.head_ref)) {
      return {
        ok: false,
        outcome: 'unsupported',
        message: 'This cloud task has no pull request yet. The only official way to steer a cloud agent remotely is an @copilot comment on its pull request (or the session page on github.com).',
      }
    }
    try {
      const pulls = await this.api<{ id: number; number: number; head: { ref: string } }[]>(`/repos/${fullName}/pulls?state=open&per_page=100`)
      const pr = pulls.find((p) => (pull?.data.id && p.id === pull.data.id) || (branch?.data.head_ref && p.head.ref === branch.data.head_ref))
      if (!pr) return { ok: false, outcome: 'failed', message: 'Could not find an open pull request for this task.' }
      await this.api(`/repos/${fullName}/issues/${pr.number}/comments`, {
        method: 'POST',
        body: JSON.stringify({ body: `@copilot ${text}` }),
      })
      this.o.registry.addActivity(session.id, 'prompt', `Instruction posted as @copilot comment on PR #${pr.number}`)
      return {
        ok: true,
        outcome: 'delivered',
        message: `Posted as an @copilot comment on ${fullName}#${pr.number} (GitHub confirmed). Copilot reacts with 👀 when it picks it up; it runs as a follow-up on the same pull request.`,
      }
    } catch (err) {
      return { ok: false, outcome: 'failed', message: `GitHub API error: ${(err as Error).message}` }
    }
  }
}
