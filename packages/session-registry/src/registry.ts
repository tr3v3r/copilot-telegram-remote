import { EventEmitter } from 'node:events'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  newId,
  TERMINAL_STATUSES,
  type ActivityEntry,
  type AgentType,
  type Interaction,
  type InteractionKind,
  type InteractionResponse,
  type QueuedPrompt,
  type Session,
  type SessionStatus,
} from '@ctr/core'

type Row = Record<string, unknown>

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  ref INTEGER NOT NULL UNIQUE,
  agent_type TEXT NOT NULL,
  repo_name TEXT,
  repo_path TEXT,
  current_task TEXT,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  ended_at INTEGER,
  last_response TEXT,
  error_details TEXT,
  pending_interaction_id TEXT,
  adapter_status TEXT NOT NULL DEFAULT 'unknown',
  agent_pid INTEGER,
  external_url TEXT,
  stop_requested INTEGER NOT NULL DEFAULT 0,
  meta TEXT NOT NULL DEFAULT '{}',
  card_messages TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS interactions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  title TEXT NOT NULL,
  details TEXT NOT NULL,
  tool_name TEXT,
  choices TEXT NOT NULL DEFAULT '[]',
  allow_freeform INTEGER NOT NULL DEFAULT 1,
  dangerous INTEGER NOT NULL DEFAULT 0,
  local_only INTEGER NOT NULL DEFAULT 0,
  response TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  delivery_note TEXT,
  messages TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_interactions_session ON interactions(session_id, state);
CREATE TABLE IF NOT EXISTS prompts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  text TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  via TEXT
);
CREATE INDEX IF NOT EXISTS idx_prompts_session ON prompts(session_id, state);
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_session ON activity(session_id, id);
CREATE TABLE IF NOT EXISTS tool_approvals (
  session_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  PRIMARY KEY (session_id, tool_name)
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS topics (
  session_id TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  thread_id INTEGER NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (session_id, chat_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_topics_thread ON topics(chat_id, thread_id);
CREATE TABLE IF NOT EXISTS project_topics (
  project TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  thread_id INTEGER NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  card_message_id INTEGER,
  PRIMARY KEY (project, chat_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_topics_thread ON project_topics(chat_id, thread_id);
CREATE TABLE IF NOT EXISTS session_aliases (
  alias_id TEXT PRIMARY KEY,
  parent_id TEXT NOT NULL,
  name TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_session_aliases_parent ON session_aliases(parent_id);
`

/** Columns added after the first release (CREATE TABLE IF NOT EXISTS doesn't add them to existing tables). */
const MIGRATIONS = ['ALTER TABLE project_topics ADD COLUMN selected_session_id TEXT']

function json<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string') return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

export interface ProjectTopic {
  project: string
  chatId: number
  threadId: number
  name: string
  cardMessageId: number | null
  selectedSessionId: string | null
}

function rowToProjectTopic(r: Row): ProjectTopic {
  return {
    project: String(r.project),
    chatId: Number(r.chat_id),
    threadId: Number(r.thread_id),
    name: String(r.name),
    cardMessageId: r.card_message_id === null || r.card_message_id === undefined ? null : Number(r.card_message_id),
    selectedSessionId: str(r.selected_session_id),
  }
}

const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v))
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))

function rowToSession(r: Row): Session {
  return {
    id: String(r.id),
    ref: Number(r.ref),
    agentType: r.agent_type as AgentType,
    repoName: str(r.repo_name),
    repoPath: str(r.repo_path),
    currentTask: str(r.current_task),
    status: r.status as SessionStatus,
    startedAt: Number(r.started_at),
    lastActivityAt: Number(r.last_activity_at),
    endedAt: num(r.ended_at),
    lastResponse: str(r.last_response),
    errorDetails: str(r.error_details),
    pendingInteractionId: str(r.pending_interaction_id),
    adapterStatus: r.adapter_status as Session['adapterStatus'],
    agentPid: num(r.agent_pid),
    externalUrl: str(r.external_url),
    stopRequested: Number(r.stop_requested) === 1,
    meta: json(r.meta, {}),
  }
}

function rowToInteraction(r: Row): Interaction {
  return {
    id: String(r.id),
    sessionId: String(r.session_id),
    kind: r.kind as InteractionKind,
    state: r.state as Interaction['state'],
    title: String(r.title),
    details: String(r.details),
    toolName: str(r.tool_name),
    choices: json(r.choices, []),
    allowFreeform: Number(r.allow_freeform) === 1,
    dangerous: Number(r.dangerous) === 1,
    localOnly: Number(r.local_only) === 1,
    response: json(r.response, null),
    createdAt: Number(r.created_at),
    resolvedAt: num(r.resolved_at),
    deliveryNote: str(r.delivery_note),
  }
}

function rowToPrompt(r: Row): QueuedPrompt {
  return {
    id: String(r.id),
    sessionId: String(r.session_id),
    text: String(r.text),
    state: r.state as QueuedPrompt['state'],
    createdAt: Number(r.created_at),
    deliveredAt: num(r.delivered_at),
    via: str(r.via),
  }
}

const SESSION_COLUMNS: Record<string, string> = {
  agentType: 'agent_type',
  repoName: 'repo_name',
  repoPath: 'repo_path',
  currentTask: 'current_task',
  status: 'status',
  startedAt: 'started_at',
  lastActivityAt: 'last_activity_at',
  endedAt: 'ended_at',
  lastResponse: 'last_response',
  errorDetails: 'error_details',
  pendingInteractionId: 'pending_interaction_id',
  adapterStatus: 'adapter_status',
  agentPid: 'agent_pid',
  externalUrl: 'external_url',
  stopRequested: 'stop_requested',
  meta: 'meta',
}

const INTERACTION_COLUMNS: Record<string, string> = {
  state: 'state',
  response: 'response',
  resolvedAt: 'resolved_at',
  deliveryNote: 'delivery_note',
  details: 'details',
}

function toSql(value: unknown): string | number | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number' || typeof value === 'string') return value
  return JSON.stringify(value)
}

export type SessionPatch = Partial<Omit<Session, 'id' | 'ref'>>

export interface CreateInteractionInput {
  sessionId: string
  kind: InteractionKind
  title: string
  details: string
  toolName?: string | null
  choices?: string[]
  allowFreeform?: boolean
  dangerous?: boolean
  localOnly?: boolean
}

export interface RegistryEvents {
  session: [session: Session, prevStatus: SessionStatus | null]
  interaction: [interaction: Interaction]
  prompt: [prompt: QueuedPrompt]
  /** A session row was deleted because it turned out to be a subagent of another chat. */
  sessionRemoved: [sessionId: string]
}

type Waiter<T> = { resolve: (value: T | null) => void; timer: NodeJS.Timeout }

export class SessionRegistry extends EventEmitter<RegistryEvents> {
  private db: DatabaseSync
  private interactionWaiters = new Map<string, Waiter<InteractionResponse>>()
  private promptWaiters = new Map<string, Waiter<QueuedPrompt[]>>()
  private inflightPrompts = new Set<string>()

  constructor(dbPath: string) {
    super()
    mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;')
    this.db.exec(SCHEMA)
    for (const sql of MIGRATIONS) {
      try {
        this.db.exec(sql)
      } catch (err) {
        if (!/duplicate column/i.test(String(err))) throw err
      }
    }
  }

  close(): void {
    this.cancelAllWaiters()
    this.db.close()
  }

  // ---------- sessions ----------

  getSession(id: string): Session | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Row | undefined
    return row ? rowToSession(row) : null
  }

  /** Accepts a numeric ref (12 or #12), a full ID, or a unique ID prefix (>= 4 chars). */
  findSession(token: string): Session | null {
    const t = token.trim().replace(/^#/, '')
    if (/^\d+$/.test(t)) {
      const row = this.db.prepare('SELECT * FROM sessions WHERE ref = ?').get(Number(t)) as Row | undefined
      if (row) return rowToSession(row)
    }
    const exact = this.getSession(t)
    if (exact) return exact
    if (t.length < 4) return null
    const rows = this.db.prepare('SELECT * FROM sessions WHERE id LIKE ? LIMIT 2').all(`${t}%`) as Row[]
    return rows.length === 1 && rows[0] ? rowToSession(rows[0]) : null
  }

  listSessions(opts: { activeOnly?: boolean; limit?: number } = {}): Session[] {
    const where = opts.activeOnly ? `WHERE status NOT IN ('COMPLETED','FAILED','STOPPED')` : ''
    const rows = this.db
      .prepare(`SELECT * FROM sessions ${where} ORDER BY last_activity_at DESC LIMIT ?`)
      .all(opts.limit ?? 50) as Row[]
    return rows.map(rowToSession)
  }

  ensureSession(id: string, init: { agentType: AgentType } & SessionPatch): { session: Session; created: boolean } {
    const existing = this.getSession(id)
    if (existing) return { session: existing, created: false }
    const now = Date.now()
    const ref = Number((this.db.prepare('SELECT COALESCE(MAX(ref), 0) + 1 AS next FROM sessions').get() as Row).next)
    this.db
      .prepare(
        `INSERT INTO sessions (id, ref, agent_type, status, started_at, last_activity_at, adapter_status, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ref, init.agentType, init.status ?? 'STARTING', init.startedAt ?? now, now, init.adapterStatus ?? 'connected', '{}')
    const { agentType: _a, status: _s, ...rest } = init
    const session = this.updateSession(id, rest, { silent: true })
    this.emit('session', session, null)
    return { session, created: true }
  }

  updateSession(id: string, patch: SessionPatch, opts: { silent?: boolean } = {}): Session {
    const before = this.getSession(id)
    if (!before) throw new Error(`Unknown session ${id}`)
    const sets: string[] = []
    const values: (string | number | null)[] = []
    for (const [key, value] of Object.entries(patch)) {
      const col = SESSION_COLUMNS[key]
      if (!col || value === undefined) continue
      sets.push(`${col} = ?`)
      values.push(key === 'meta' ? JSON.stringify({ ...before.meta, ...(value as object) }) : toSql(value))
    }
    if (patch.status && TERMINAL_STATUSES.has(patch.status) && patch.endedAt === undefined && !before.endedAt) {
      sets.push('ended_at = ?')
      values.push(Date.now())
    }
    if (sets.length > 0) {
      this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...values, id)
    }
    const after = this.getSession(id)!
    if (!opts.silent) this.emit('session', after, before.status)
    return after
  }

  touch(id: string, patch: SessionPatch = {}): Session {
    return this.updateSession(id, { ...patch, lastActivityAt: Date.now() })
  }

  // ---------- activity ----------

  addActivity(sessionId: string, kind: string, text: string): void {
    this.db
      .prepare('INSERT INTO activity (session_id, at, kind, text) VALUES (?, ?, ?, ?)')
      .run(sessionId, Date.now(), kind, text.slice(0, 2000))
  }

  recentActivity(sessionId: string, limit = 20): ActivityEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM activity WHERE session_id = ? ORDER BY id DESC LIMIT ?')
      .all(sessionId, limit) as Row[]
    return rows.reverse().map((r) => ({
      id: Number(r.id),
      sessionId: String(r.session_id),
      at: Number(r.at),
      kind: String(r.kind),
      text: String(r.text),
    }))
  }

  /** Housekeeping: drop old activity and long-finished sessions. */
  prune(maxAgeDays = 14): void {
    const cutoff = Date.now() - maxAgeDays * 86_400_000
    this.db.prepare('DELETE FROM activity WHERE at < ?').run(cutoff)
    const old = this.db
      .prepare(`SELECT id FROM sessions WHERE ended_at IS NOT NULL AND ended_at < ?`)
      .all(cutoff) as Row[]
    for (const r of old) this.deleteSession(String(r.id))
    this.db.prepare('DELETE FROM session_aliases WHERE started_at < ? AND parent_id NOT IN (SELECT id FROM sessions)').run(cutoff)
  }

  deleteSession(id: string): void {
    this.db.prepare('DELETE FROM interactions WHERE session_id = ?').run(id)
    this.db.prepare('DELETE FROM prompts WHERE session_id = ?').run(id)
    this.db.prepare('DELETE FROM tool_approvals WHERE session_id = ?').run(id)
    this.db.prepare('DELETE FROM activity WHERE session_id = ?').run(id)
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id)
  }

  // ---------- subagents (their hook events use their own session ID; they belong to the parent chat) ----------

  /**
   * Records that hook events with `aliasId` come from a subagent of `parentId`. A session that was already
   * created for the subagent is folded away. Returns true when the alias is new.
   */
  setAlias(aliasId: string, parentId: string, name: string | null): boolean {
    if (aliasId === parentId) return false
    const root = this.aliasParent(parentId) ?? parentId
    const result = this.db
      .prepare('INSERT INTO session_aliases (alias_id, parent_id, name, started_at) VALUES (?, ?, ?, ?) ON CONFLICT(alias_id) DO NOTHING')
      .run(aliasId, root, name, Date.now())
    if (this.getSession(aliasId)) {
      this.deleteSession(aliasId)
      this.emit('sessionRemoved', aliasId)
    }
    return Number(result.changes) > 0
  }

  aliasParent(aliasId: string): string | null {
    const row = this.db.prepare('SELECT parent_id FROM session_aliases WHERE alias_id = ?').get(aliasId) as Row | undefined
    return row ? String(row.parent_id) : null
  }

  aliasName(aliasId: string): string | null {
    const row = this.db.prepare('SELECT name FROM session_aliases WHERE alias_id = ?').get(aliasId) as Row | undefined
    return str(row?.name)
  }

  endAlias(aliasId: string): void {
    this.db.prepare('UPDATE session_aliases SET ended_at = ? WHERE alias_id = ? AND ended_at IS NULL').run(Date.now(), aliasId)
  }

  /** Subagents of a chat that started recently and haven't stopped (stale ones are ignored). */
  runningSubagents(parentId: string, maxAgeMs = 6 * 3_600_000): { id: string; name: string | null }[] {
    const rows = this.db
      .prepare('SELECT alias_id, name FROM session_aliases WHERE parent_id = ? AND ended_at IS NULL AND started_at > ? ORDER BY started_at')
      .all(parentId, Date.now() - maxAgeMs) as Row[]
    return rows.map((r) => ({ id: String(r.alias_id), name: str(r.name) }))
  }

  // ---------- interactions ----------

  createInteraction(input: CreateInteractionInput): Interaction {
    const id = newId()
    this.db
      .prepare(
        `INSERT INTO interactions (id, session_id, kind, state, title, details, tool_name, choices, allow_freeform, dangerous, local_only, created_at)
         VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sessionId,
        input.kind,
        input.title,
        input.details,
        input.toolName ?? null,
        JSON.stringify(input.choices ?? []),
        input.allowFreeform === false ? 0 : 1,
        input.dangerous ? 1 : 0,
        input.localOnly ? 1 : 0,
        Date.now(),
      )
    const interaction = this.getInteraction(id)!
    this.emit('interaction', interaction)
    return interaction
  }

  getInteraction(id: string): Interaction | null {
    const row = this.db.prepare('SELECT * FROM interactions WHERE id = ?').get(id) as Row | undefined
    return row ? rowToInteraction(row) : null
  }

  pendingInteractions(sessionId?: string): Interaction[] {
    const rows = (
      sessionId
        ? this.db.prepare(`SELECT * FROM interactions WHERE state = 'pending' AND session_id = ? ORDER BY created_at`).all(sessionId)
        : this.db.prepare(`SELECT * FROM interactions WHERE state = 'pending' ORDER BY created_at`).all()
    ) as Row[]
    return rows.map(rowToInteraction)
  }

  updateInteraction(id: string, patch: Partial<Pick<Interaction, 'state' | 'response' | 'resolvedAt' | 'deliveryNote' | 'details'>>): Interaction {
    const sets: string[] = []
    const values: (string | number | null)[] = []
    for (const [key, value] of Object.entries(patch)) {
      const col = INTERACTION_COLUMNS[key]
      if (!col || value === undefined) continue
      sets.push(`${col} = ?`)
      values.push(toSql(value))
    }
    if (sets.length) this.db.prepare(`UPDATE interactions SET ${sets.join(', ')} WHERE id = ?`).run(...values, id)
    const interaction = this.getInteraction(id)!
    this.emit('interaction', interaction)
    return interaction
  }

  getInteractionMessages(id: string): Record<string, number> {
    const row = this.db.prepare('SELECT messages FROM interactions WHERE id = ?').get(id) as Row | undefined
    return json(row?.messages, {})
  }

  setInteractionMessage(id: string, chatId: number, messageId: number): void {
    const map = { ...this.getInteractionMessages(id), [String(chatId)]: messageId }
    this.db.prepare('UPDATE interactions SET messages = ? WHERE id = ?').run(JSON.stringify(map), id)
  }

  getCardMessages(sessionId: string): Record<string, number> {
    const row = this.db.prepare('SELECT card_messages FROM sessions WHERE id = ?').get(sessionId) as Row | undefined
    return json(row?.card_messages, {})
  }

  setCardMessage(sessionId: string, chatId: number, messageId: number | null): void {
    const map = this.getCardMessages(sessionId)
    if (messageId === null) delete map[String(chatId)]
    else map[String(chatId)] = messageId
    this.db.prepare('UPDATE sessions SET card_messages = ? WHERE id = ?').run(JSON.stringify(map), sessionId)
  }

  /** Called by the hook handler while it holds a hook request open. */
  waitForInteraction(id: string, timeoutMs: number, signal: AbortSignal): Promise<InteractionResponse | null> {
    return this.wait(this.interactionWaiters, id, timeoutMs, signal)
  }

  hasInteractionWaiter(id: string): boolean {
    return this.interactionWaiters.has(id)
  }

  /** Resolves a waiting hook. Returns false when nothing is waiting any more (hook timed out / session gone). */
  answerInteraction(id: string, response: InteractionResponse): boolean {
    const waiter = this.interactionWaiters.get(id)
    if (!waiter) return false
    this.interactionWaiters.delete(id)
    clearTimeout(waiter.timer)
    this.updateInteraction(id, { state: 'answered', response, resolvedAt: Date.now() })
    waiter.resolve(response)
    return true
  }

  // ---------- prompts ----------

  queuePrompt(sessionId: string, text: string): QueuedPrompt {
    const id = newId()
    this.db
      .prepare(`INSERT INTO prompts (id, session_id, text, state, created_at) VALUES (?, ?, ?, 'queued', ?)`)
      .run(id, sessionId, text, Date.now())
    const prompt = this.getPrompt(id)!
    this.emit('prompt', prompt)
    const waiter = this.promptWaiters.get(sessionId)
    if (waiter) {
      const taken = this.takeQueuedPrompts(sessionId)
      if (taken.length) {
        this.promptWaiters.delete(sessionId)
        clearTimeout(waiter.timer)
        waiter.resolve(taken)
      }
    }
    return prompt
  }

  getPrompt(id: string): QueuedPrompt | null {
    const row = this.db.prepare('SELECT * FROM prompts WHERE id = ?').get(id) as Row | undefined
    return row ? rowToPrompt(row) : null
  }

  queuedPrompts(sessionId: string): QueuedPrompt[] {
    const rows = this.db
      .prepare(`SELECT * FROM prompts WHERE session_id = ? AND state = 'queued' ORDER BY created_at`)
      .all(sessionId) as Row[]
    return rows.map(rowToPrompt)
  }

  /** Takes queued prompts for delivery. They stay 'queued' in the DB until markPromptsDelivered/releasePrompts. */
  takeQueuedPrompts(sessionId: string): QueuedPrompt[] {
    const prompts = this.queuedPrompts(sessionId).filter((p) => !this.inflightPrompts.has(p.id))
    for (const p of prompts) this.inflightPrompts.add(p.id)
    return prompts
  }

  releasePrompts(ids: string[]): void {
    for (const id of ids) this.inflightPrompts.delete(id)
  }

  markPrompts(ids: string[], state: QueuedPrompt['state'], via: string): void {
    for (const id of ids) {
      this.inflightPrompts.delete(id)
      this.db
        .prepare('UPDATE prompts SET state = ?, delivered_at = ?, via = ? WHERE id = ?')
        .run(state, Date.now(), via, id)
      const p = this.getPrompt(id)
      if (p) this.emit('prompt', p)
    }
  }

  cancelQueuedPrompts(sessionId: string, via: string): number {
    const ids = this.queuedPrompts(sessionId).map((p) => p.id)
    this.markPrompts(ids, 'cancelled', via)
    return ids.length
  }

  waitForPrompt(sessionId: string, timeoutMs: number, signal: AbortSignal): Promise<QueuedPrompt[] | null> {
    const ready = this.takeQueuedPrompts(sessionId)
    if (ready.length) return Promise.resolve(ready)
    return this.wait(this.promptWaiters, sessionId, timeoutMs, signal)
  }

  hasPromptWaiter(sessionId: string): boolean {
    return this.promptWaiters.has(sessionId)
  }

  /** Releases an idle hold without a prompt (used by stop). */
  releasePromptWaiter(sessionId: string): boolean {
    const waiter = this.promptWaiters.get(sessionId)
    if (!waiter) return false
    this.promptWaiters.delete(sessionId)
    clearTimeout(waiter.timer)
    waiter.resolve(null)
    return true
  }

  // ---------- approvals & settings ----------

  isToolApprovedForSession(sessionId: string, toolName: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM tool_approvals WHERE session_id = ? AND tool_name = ?').get(sessionId, toolName)
  }

  approveToolForSession(sessionId: string, toolName: string): void {
    this.db.prepare('INSERT OR IGNORE INTO tool_approvals (session_id, tool_name) VALUES (?, ?)').run(sessionId, toolName)
  }

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as Row | undefined
    return row ? String(row.value) : null
  }

  setSetting(key: string, value: string): void {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  // ---------- Telegram project topics (one per project and chat) ----------

  getProjectTopic(project: string, chatId: number): ProjectTopic | null {
    const row = this.db.prepare('SELECT * FROM project_topics WHERE project = ? AND chat_id = ?').get(project, chatId) as Row | undefined
    return row ? rowToProjectTopic(row) : null
  }

  setProjectTopic(project: string, chatId: number, threadId: number, name: string): void {
    this.db
      .prepare(
        `INSERT INTO project_topics (project, chat_id, thread_id, name) VALUES (?, ?, ?, ?)
         ON CONFLICT(project, chat_id) DO UPDATE SET thread_id = excluded.thread_id, name = excluded.name, card_message_id = NULL`,
      )
      .run(project, chatId, threadId, name)
  }

  /** The chat shown in a project topic; null = follow the most recently active one. */
  setProjectSelection(project: string, chatId: number, sessionId: string | null): void {
    this.db.prepare('UPDATE project_topics SET selected_session_id = ? WHERE project = ? AND chat_id = ?').run(sessionId, project, chatId)
  }

  setProjectCard(project: string, chatId: number, messageId: number | null): void {
    this.db.prepare('UPDATE project_topics SET card_message_id = ? WHERE project = ? AND chat_id = ?').run(messageId, project, chatId)
  }

  findProjectByThread(chatId: number, threadId: number): string | null {
    const row = this.db.prepare('SELECT project FROM project_topics WHERE chat_id = ? AND thread_id = ?').get(chatId, threadId) as Row | undefined
    return row ? String(row.project) : null
  }

  listProjectTopics(): ProjectTopic[] {
    return (this.db.prepare('SELECT * FROM project_topics').all() as Row[]).map(rowToProjectTopic)
  }

  removeProjectTopic(project: string, chatId: number): void {
    this.db.prepare('DELETE FROM project_topics WHERE project = ? AND chat_id = ?').run(project, chatId)
  }

  /** Per-session topics from older versions (before topics were grouped by project). */
  legacyTopics(): { sessionId: string; chatId: number; threadId: number }[] {
    const rows = this.db.prepare('SELECT session_id, chat_id, thread_id FROM topics').all() as Row[]
    return rows.map((r) => ({ sessionId: String(r.session_id), chatId: Number(r.chat_id), threadId: Number(r.thread_id) }))
  }

  // ---------- legacy Telegram topics (one per session and chat) ----------

  getTopic(sessionId: string, chatId: number): { threadId: number; name: string } | null {
    const row = this.db.prepare('SELECT thread_id, name FROM topics WHERE session_id = ? AND chat_id = ?').get(sessionId, chatId) as Row | undefined
    return row ? { threadId: Number(row.thread_id), name: String(row.name) } : null
  }

  setTopic(sessionId: string, chatId: number, threadId: number, name: string): void {
    this.db
      .prepare('INSERT INTO topics (session_id, chat_id, thread_id, name) VALUES (?, ?, ?, ?) ON CONFLICT(session_id, chat_id) DO UPDATE SET thread_id = excluded.thread_id, name = excluded.name')
      .run(sessionId, chatId, threadId, name)
  }

  findSessionByTopic(chatId: number, threadId: number): Session | null {
    const row = this.db.prepare('SELECT session_id FROM topics WHERE chat_id = ? AND thread_id = ?').get(chatId, threadId) as Row | undefined
    return row ? this.getSession(String(row.session_id)) : null
  }

  /** Topics whose session has ended (or was pruned), i.e. safe to delete in Telegram. */
  endedTopics(): { sessionId: string; chatId: number; threadId: number }[] {
    const rows = this.db
      .prepare(
        `SELECT t.session_id, t.chat_id, t.thread_id FROM topics t LEFT JOIN sessions s ON s.id = t.session_id
         WHERE s.id IS NULL OR s.ended_at IS NOT NULL OR s.status IN ('COMPLETED', 'FAILED', 'DISCONNECTED')`,
      )
      .all() as Row[]
    return rows.map((r) => ({ sessionId: String(r.session_id), chatId: Number(r.chat_id), threadId: Number(r.thread_id) }))
  }

  removeTopic(sessionId: string, chatId: number): void {
    this.db.prepare('DELETE FROM topics WHERE session_id = ? AND chat_id = ?').run(sessionId, chatId)
  }

  // ---------- internals ----------

  private wait<T>(map: Map<string, Waiter<T>>, key: string, timeoutMs: number, signal: AbortSignal): Promise<T | null> {
    const previous = map.get(key)
    if (previous) {
      clearTimeout(previous.timer)
      previous.resolve(null)
    }
    return new Promise<T | null>((resolve) => {
      const finish = (value: T | null) => {
        if (map.get(key)?.resolve === wrapped) map.delete(key)
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const wrapped = (value: T | null) => finish(value)
      const onAbort = () => finish(null)
      const timer = setTimeout(() => finish(null), timeoutMs)
      signal.addEventListener('abort', onAbort, { once: true })
      map.set(key, { resolve: wrapped, timer })
    })
  }

  cancelAllWaiters(): void {
    for (const map of [this.interactionWaiters, this.promptWaiters] as Map<string, Waiter<unknown>>[]) {
      for (const [key, w] of map) {
        clearTimeout(w.timer)
        map.delete(key)
        w.resolve(null)
      }
    }
  }
}
