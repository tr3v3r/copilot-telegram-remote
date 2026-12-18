import { autoRetry } from '@grammyjs/auto-retry'
import { Bot, GrammyError, InlineKeyboard, Keyboard, type Context } from 'grammy'
import {
  escapeHtml as e,
  formatDuration,
  RateLimiter,
  TERMINAL_STATUSES,
  truncate,
  type AgentType,
  type AppConfig,
  type DeliveryResult,
  type Interaction,
  type Logger,
  type QueuedPrompt,
  type Session,
  type SessionController,
  type SessionStatus,
} from '@ctr/core'
import type { SessionRegistry } from '@ctr/session-registry'
import {
  buildDashboardState,
  dashboardWidgetHtml,
  interactionCheck,
  renderTextDashboard,
  textDashboardKeyboard,
  type DashboardSession,
} from './dashboard.js'
import {
  HELP_TEXT,
  interactionKeyboard,
  renderHealth,
  renderInteraction,
  renderLogs,
  renderSessionCard,
  projectKeyboard,
  renderProjectCard,
  type ProjectCardItem,
  type ProjectCardView,
  renderSessionList,
  sessionKeyboard,
  sessionTitle,
} from './render.js'

const MAX_TEXT = 3800
const DRAFT_INTERVAL_MS = 4000
const DASHBOARD_DEBOUNCE_MS = 1500
const DASHBOARD_MESSAGE_TTL_MS = 30_000
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const KB_DASHBOARD = '📊 Dashboard'
const KB_AWAY = '🏃 Away'
const KB_PRESENT = '💻 Present'

const AGENT_SHORT: Record<AgentType, string> = { cli: 'CLI', vscode: 'VS Code', cloud: 'Cloud' }
/** Topic icon colours allowed by createForumTopic. */
const TOPIC_COLOR = { cli: 7322096, vscode: 13338331, cloud: 16766590 } as const satisfies Record<AgentType, number>
const ENDED_STATUSES: ReadonlySet<SessionStatus> = new Set(['COMPLETED', 'FAILED', 'DISCONNECTED'])
const PROJECT_CARD_DEBOUNCE_MS = 700

/** Sessions are grouped into one topic per project (repository). */
const projectKey = (s: Session): string => (s.repoName ?? 'other').toLowerCase()
const isLive = (s: Session): boolean => !s.endedAt && !ENDED_STATUSES.has(s.status)

type ReplyTarget =
  | { kind: 'answer'; interactionId: string; expires: number }
  | { kind: 'prompt'; sessionId: string; expires: number }
  | { kind: 'new'; repoPath: string; expires: number }

/** A message that can still be run as a new session (inline button), e.g. because its session is idle at the Mac prompt. */
interface LaunchOffer {
  repoPath: string
  text: string
  expires: number
}

interface SendOptions {
  kb?: InlineKeyboard
  silent?: boolean
}

interface DashboardRef {
  id: number
  kind: 'widget' | 'text'
}

interface RemovableTopic {
  chatId: number
  threadId: number
  remove: () => void
}

interface ReactionTarget {
  chatId: number
  messageId: number
}

interface Ack extends ReactionTarget {
  text: string
  at: number
  /** reaction finalised (👍/🤷) */
  done: boolean
  /** a prompt delivery event was already attributed to this message */
  matched: boolean
}

const ACK_TTL_MS = 3_600_000
const LAUNCH_OFFER_TTL_MS = 3_600_000
/** Sessions whose Copilot process can no longer take instructions; a message for them starts (or resumes) one. */
const isEnded = (s: Session): boolean => TERMINAL_STATUSES.has(s.status) || s.status === 'DISCONNECTED'
const canLaunchIn = (s: Session): boolean => s.agentType !== 'cloud' && !!s.repoPath

export interface TelegramServiceOptions {
  config: AppConfig
  registry: SessionRegistry
  controller: SessionController
  logger: Logger
}

export class TelegramService {
  readonly bot: Bot
  status: 'connecting' | 'connected' | 'error' = 'connecting'
  private readonly config: AppConfig
  private readonly registry: SessionRegistry
  private readonly controller: SessionController
  private readonly log: Logger
  private readonly chats: number[]
  private readonly allowed: Set<number>
  private readonly sendQueues = new Map<number, Promise<unknown>>()
  private readonly replyTargets = new Map<string, ReplyTarget>()
  private readonly launchOffers = new Map<string, LaunchOffer>()
  private launchOfferSeq = 0
  private readonly cardTimers = new Map<string, NodeJS.Timeout>()
  private readonly projectCardTimers = new Map<string, { timer: NodeJS.Timeout; repost: boolean }>()
  private readonly progressAt = new Map<string, number>()
  private readonly draftAt = new Map<string, number>()
  private readonly noticeAt = new Map<string, number>()
  private readonly confirmDanger = new Set<string>()
  private readonly topicCreation = new Map<string, Promise<number | undefined>>()
  /** User messages in topics waiting for a delivery confirmation (reaction 👀 → 👍), by session and by interaction. */
  private readonly promptAcks = new Map<string, Ack[]>()
  private readonly interactionAcks = new Map<string, Ack>()
  private readonly dashboardPushed = new Map<number, string>()
  private readonly limiter = new RateLimiter(20, 1)
  private topicsEnabled = false
  private draftsEnabled: boolean
  private widgetsEnabled: boolean
  private dashboardTimer: NodeJS.Timeout | null = null
  private dashboardMessage: { text: string; until: number } | null = null
  private stopping = false
  private healthTimer: NodeJS.Timeout | null = null

  constructor(o: TelegramServiceOptions) {
    this.config = o.config
    this.registry = o.registry
    this.controller = o.controller
    this.log = o.logger.child({ component: 'telegram' })
    this.allowed = new Set(o.config.TELEGRAM_ALLOWED_USER_IDS)
    this.chats = [...this.allowed]
    this.draftsEnabled = o.config.PROGRESS_NOTIFICATIONS === 'draft'
    this.widgetsEnabled = o.config.TELEGRAM_DASHBOARD === 'widget'
    this.bot = new Bot(o.config.TELEGRAM_BOT_TOKEN, o.config.TELEGRAM_API_ROOT ? { client: { apiRoot: o.config.TELEGRAM_API_ROOT } } : undefined)
    this.bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 30 }))
    this.setupMiddleware()
    this.setupWidgetQueries()
    this.setupCommands()
    this.setupCallbacks()
    this.setupText()
    this.bot.catch((err) => this.log.error({ err: err.error }, 'telegram handler error'))

    this.registry.on('session', (s, prev) => this.onSession(s, prev))
    this.registry.on('interaction', (i) => this.onInteraction(i))
    this.registry.on('prompt', (p) => this.onPrompt(p))
    this.registry.on('sessionRemoved', () => {
      this.scheduleDashboard()
      this.refreshAllProjectCards()
    })
  }

  // ---------- lifecycle ----------

  async start(): Promise<void> {
    await this.bot.init()
    await this.setupTopics()
    await this.bot.api.setMyCommands([
      { command: 'dashboard', description: 'Live dashboard' },
      { command: 'sessions', description: 'List active Copilot sessions' },
      { command: 'status', description: 'Service status or a session card' },
      { command: 'reply', description: '<id> <message> — answer the agent' },
      { command: 'prompt', description: '<id> <message> — send instructions' },
      { command: 'new', description: '[project] <message> — start a Copilot CLI session' },
      { command: 'stop', description: '<id> — stop the agent' },
      { command: 'logs', description: '<id> — recent activity' },
      { command: 'away', description: 'Route approvals/questions to Telegram' },
      { command: 'present', description: 'Handle prompts on the Mac' },
      { command: 'allowall', description: '[on|off] — auto-approve tools in away mode' },
      { command: 'cleanup', description: 'Delete topics of projects with no live sessions' },
      { command: 'help', description: 'Help' },
    ])
    this.log.info({ username: this.bot.botInfo.username, topics: this.topicsEnabled }, 'telegram bot initialised')
    if (this.topicsEnabled) void this.removeLegacyTopics().catch((err) => this.log.warn({ err }, 'legacy topic cleanup failed'))
    this.refreshAllProjectCards()
    void this.runPolling()
    this.healthTimer = setInterval(() => void this.checkConnection(), 120_000)
    for (const chatId of this.chats) if (!this.dashboardRef(chatId)) void this.sendDashboard(chatId)
    this.scheduleDashboard()
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.healthTimer) clearInterval(this.healthTimer)
    if (this.dashboardTimer) clearTimeout(this.dashboardTimer)
    for (const t of this.cardTimers.values()) clearTimeout(t)
    for (const t of this.projectCardTimers.values()) clearTimeout(t.timer)
    await this.bot.stop().catch(() => undefined)
  }

  private get botUsername(): string {
    return this.bot.botInfo.username ?? ''
  }

  /** Enables topic mode (one topic per project) and the topic sidebar on the bot, unless TELEGRAM_TOPICS=off. */
  private async setupTopics(): Promise<void> {
    if (this.config.TELEGRAM_TOPICS === 'off') return
    const info = this.bot.botInfo as typeof this.bot.botInfo & { has_topics_enabled?: boolean; has_topic_sidebar?: boolean }
    try {
      if (!info.has_topics_enabled || !info.has_topic_sidebar) {
        await this.bot.api.setMySettings({ has_topics_enabled: true, has_topic_sidebar: true, allows_users_to_create_topics: false })
        this.log.info('enabled topic mode for the bot (one topic per project)')
      }
      this.topicsEnabled = true
    } catch (err) {
      this.log.warn({ err }, 'could not enable topic mode; using a single chat')
    }
  }

  private async runPolling(): Promise<void> {
    while (!this.stopping) {
      try {
        this.status = 'connecting'
        await this.bot.start({
          allowed_updates: ['message', 'callback_query', 'widget_query'],
          onStart: () => {
            this.status = 'connected'
            this.log.info('telegram polling started')
          },
        })
      } catch (err) {
        if (this.stopping) break
        this.status = 'error'
        this.log.error({ err }, 'telegram polling crashed; restarting in 5s')
        await sleep(5000)
      }
    }
  }

  private async checkConnection(): Promise<void> {
    try {
      await this.bot.api.getMe()
      if (this.status === 'error') this.status = 'connected'
    } catch (err) {
      this.status = 'error'
      this.log.warn({ err }, 'telegram connectivity check failed')
    }
  }

  // ---------- outgoing ----------

  private enqueue<T>(chatId: number, fn: () => Promise<T>): Promise<T | undefined> {
    const prev = this.sendQueues.get(chatId) ?? Promise.resolve()
    const next = prev.then(fn).catch((err: unknown) => {
      this.logSendError(chatId, err)
      return undefined
    })
    this.sendQueues.set(chatId, next.then(() => sleep(50)))
    return next
  }

  private logSendError(chatId: number, err: unknown): void {
    if (err instanceof GrammyError && err.error_code === 403) {
      this.log.warn({ chatId }, 'cannot message user: open the bot in Telegram and press Start')
      return
    }
    this.log.error({ err, chatId }, 'telegram send failed')
  }

  /** Messages that aren't about one session go to the main chat (the General topic when topics are on). */
  async broadcast(text: string, keyboard?: InlineKeyboard, opts: { silent?: boolean } = {}): Promise<number> {
    let sent = 0
    for (const chatId of this.chats) {
      const msg = await this.enqueue(chatId, () =>
        this.bot.api.sendMessage(chatId, truncate(text, MAX_TEXT), {
          parse_mode: 'HTML',
          reply_markup: keyboard,
          disable_notification: opts.silent,
          link_preview_options: { is_disabled: true },
        }),
      )
      if (msg) sent++
    }
    return sent
  }

  /** Called by the server whenever the remote mode changes (Telegram, VS Code, Mac app, auto-away). */
  onModeChanged(): void {
    this.scheduleDashboard()
  }

  private topicName(s: Session): string {
    return truncate(s.repoName ?? 'Other sessions', 128)
  }

  /** Returns the session's project topic in this chat, creating it on first use. Undefined = send to the main chat. */
  private async threadFor(s: Session, chatId: number, create = true): Promise<number | undefined> {
    if (!this.topicsEnabled) return undefined
    const project = projectKey(s)
    const existing = this.registry.getProjectTopic(project, chatId)
    if (existing) return existing.threadId
    if (!create) return undefined
    const key = `${project}:${chatId}`
    let pending = this.topicCreation.get(key)
    if (!pending) {
      pending = this.enqueue(chatId, async () => {
        const name = this.topicName(s)
        const topic = await this.bot.api.createForumTopic(chatId, name, { icon_color: TOPIC_COLOR[s.agentType] })
        this.registry.setProjectTopic(project, chatId, topic.message_thread_id, name)
        this.scheduleDashboard()
        return topic.message_thread_id
      }).finally(() => this.topicCreation.delete(key))
      this.topicCreation.set(key, pending)
    }
    return pending
  }

  private projectThread(s: Session, chatId: number): number | null {
    return this.topicsEnabled ? (this.registry.getProjectTopic(projectKey(s), chatId)?.threadId ?? null) : null
  }

  private isThreadGone(err: unknown): boolean {
    return err instanceof GrammyError && /thread not found|TOPIC_(DELETED|CLOSED|ID_INVALID)|message thread/i.test(err.description)
  }

  /** Sends a message about a session into its topic; recreates the topic once if it was deleted. */
  private async sendToSession(s: Session, chatId: number, text: string, opts: SendOptions = {}): Promise<number | undefined> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const thread = await this.threadFor(s, chatId)
      let threadGone = false
      const msg = await this.enqueue(chatId, async () => {
        try {
          return await this.bot.api.sendMessage(chatId, truncate(text, MAX_TEXT), {
            parse_mode: 'HTML',
            reply_markup: opts.kb,
            message_thread_id: thread,
            disable_notification: opts.silent,
            link_preview_options: { is_disabled: true },
          })
        } catch (err) {
          if (thread && this.isThreadGone(err)) {
            threadGone = true
            return undefined
          }
          throw err
        }
      })
      if (!threadGone) return msg?.message_id
      this.registry.removeProjectTopic(projectKey(s), chatId)
    }
    return undefined
  }

  private async broadcastSession(s: Session, text: string, opts: SendOptions = {}): Promise<void> {
    for (const chatId of this.chats) await this.sendToSession(s, chatId, text, opts)
  }

  private async editOrSend(chatId: number, messageId: number | undefined, text: string, keyboard: InlineKeyboard | undefined, s?: Session, silent = false): Promise<number | undefined> {
    const body = truncate(text, MAX_TEXT)
    if (messageId) {
      const result = await this.enqueue(chatId, async () => {
        try {
          await this.bot.api.editMessageText(chatId, messageId, body, { parse_mode: 'HTML', reply_markup: keyboard, link_preview_options: { is_disabled: true } })
          return messageId
        } catch (err) {
          if (err instanceof GrammyError && /not modified/.test(err.description)) return messageId
          if (err instanceof GrammyError && /not found|can't be edited/.test(err.description)) return -1
          throw err
        }
      })
      if (result !== -1) return result ?? undefined
    }
    if (s) return this.sendToSession(s, chatId, body, { kb: keyboard, silent })
    const msg = await this.enqueue(chatId, () =>
      this.bot.api.sendMessage(chatId, body, { parse_mode: 'HTML', reply_markup: keyboard, disable_notification: silent, link_preview_options: { is_disabled: true } }),
    )
    return msg?.message_id
  }

  private cardParts(s: Session): { text: string; kb: InlineKeyboard } {
    const caps = this.controller.capabilities(s)
    const pending = s.pendingInteractionId ? this.registry.getInteraction(s.pendingInteractionId) : null
    const live = pending?.state === 'pending' ? pending : null
    return {
      text: renderSessionCard(s, caps, live, this.controller.getRemoteMode(), this.registry.queuedPrompts(s.id).length),
      kb: sessionKeyboard(s, caps, live),
    }
  }

  /** Refreshes session cards the user asked for explicitly (🔄 Card) and the session's project card. */
  private async updateCard(sessionId: string): Promise<void> {
    const s = this.registry.getSession(sessionId)
    if (!s) return
    this.scheduleProjectCard(s)
    const existing = this.registry.getCardMessages(s.id)
    if (!Object.keys(existing).length) return
    const { text, kb } = this.cardParts(s)
    for (const chatId of this.chats) {
      const mid = existing[String(chatId)]
      if (!mid) continue
      if ((await this.editMessage(chatId, mid, text, kb)) === false) this.registry.setCardMessage(s.id, chatId, null)
    }
  }

  /** Edits a message in place; false = the message is gone. */
  private editMessage(chatId: number, messageId: number, text: string, kb?: InlineKeyboard): Promise<boolean | undefined> {
    return this.enqueue(chatId, async () => {
      try {
        await this.bot.api.editMessageText(chatId, messageId, truncate(text, MAX_TEXT), { parse_mode: 'HTML', reply_markup: kb, link_preview_options: { is_disabled: true } })
        return true
      } catch (err) {
        if (err instanceof GrammyError && /not modified/.test(err.description)) return true
        if (err instanceof GrammyError && /not found|can't be edited/.test(err.description)) return false
        throw err
      }
    })
  }

  private scheduleCard(sessionId: string, delayMs: number): void {
    if (this.cardTimers.has(sessionId)) return
    this.cardTimers.set(
      sessionId,
      setTimeout(() => {
        this.cardTimers.delete(sessionId)
        void this.updateCard(sessionId)
      }, delayMs),
    )
  }

  // ---------- project card (one message per project topic showing one chat at a time) ----------

  private projectSessions(project: string): Session[] {
    return this.registry
      .listSessions({ activeOnly: true, limit: 200 })
      .filter((x) => isLive(x) && projectKey(x) === project)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
  }

  private cardItem(x: Session): ProjectCardItem {
    const p = x.pendingInteractionId ? this.registry.getInteraction(x.pendingInteractionId) : null
    return {
      session: x,
      pending: p?.state === 'pending' ? p : null,
      caps: this.controller.capabilities(x),
      queued: this.registry.queuedPrompts(x.id).length,
      subagents: this.registry.runningSubagents(x.id).map((a) => a.name),
    }
  }

  /**
   * The chat a project topic is about: the one the user picked, else (with preferPending) one waiting for an answer,
   * else the most recently active one.
   */
  private shownSession(project: string, chatId: number, sessions = this.projectSessions(project), preferPending = false): { session: Session | null; picked: boolean } {
    const waiting = () =>
      sessions.find((x) => {
        const i = x.pendingInteractionId ? this.registry.getInteraction(x.pendingInteractionId) : null
        return i?.state === 'pending'
      })
    if (preferPending) {
      const w = waiting()
      if (w) return { session: w, picked: false }
    }
    const selected = this.registry.getProjectTopic(project, chatId)?.selectedSessionId
    const picked = selected ? sessions.find((x) => x.id === selected) : undefined
    if (picked) return { session: picked, picked: true }
    return { session: sessions[0] ?? null, picked: false }
  }

  private isShown(s: Session, chatId: number): boolean {
    return !this.topicsEnabled || this.shownSession(projectKey(s), chatId).session?.id === s.id
  }

  private projectView(project: string, chatId: number, name: string, picker = false): ProjectCardView {
    const sessions = this.projectSessions(project)
    const { session, picked } = this.shownSession(project, chatId, sessions)
    return {
      name,
      shown: session ? this.cardItem(session) : null,
      picked,
      others: sessions.filter((x) => x.id !== session?.id).map((x) => this.cardItem(x)),
      picker,
    }
  }

  /** Debounced; repost = send the card again at the bottom of the topic (e.g. a new chat started). */
  private scheduleProjectCard(s: Session, repost = false): void {
    if (!this.topicsEnabled) return
    const project = projectKey(s)
    const pending = this.projectCardTimers.get(project)
    if (pending) {
      pending.repost ||= repost
      return
    }
    const entry = {
      repost,
      timer: setTimeout(() => {
        this.projectCardTimers.delete(project)
        void this.updateProjectCard(project, s, entry.repost).catch((err) => this.log.error({ err }, 'project card update failed'))
      }, PROJECT_CARD_DEBOUNCE_MS),
    }
    this.projectCardTimers.set(project, entry)
  }

  private refreshAllProjectCards(): void {
    const seen = new Set<string>()
    for (const s of this.registry.listSessions({ limit: 200 })) {
      const key = projectKey(s)
      if (seen.has(key) || !this.chats.some((c) => this.registry.getProjectTopic(key, c))) continue
      seen.add(key)
      this.scheduleProjectCard(s)
    }
  }

  private async updateProjectCard(project: string, sample: Session, repost: boolean, onlyChat?: number, picker = false): Promise<void> {
    const name = sample.repoName ?? 'Other sessions'
    for (const chatId of onlyChat === undefined ? this.chats : [onlyChat]) {
      const view = this.projectView(project, chatId, name, picker)
      const live = Boolean(view.shown)
      let topic = this.registry.getProjectTopic(project, chatId)
      // Only create a topic for a project that has something to show.
      if (!topic && (!repost || !live)) continue
      if (!topic) {
        await this.threadFor(sample, chatId)
        topic = this.registry.getProjectTopic(project, chatId)
        if (!topic) continue
      }
      const text = renderProjectCard(view, this.controller.getRemoteMode())
      const kb = projectKeyboard(view)
      const old = topic.cardMessageId
      if (old && !repost && (await this.editMessage(chatId, old, text, kb)) !== false) continue
      if (!live && !old) continue
      const mid = await this.sendToSession(sample, chatId, text, { kb, silent: true })
      if (!mid) continue
      this.registry.setProjectCard(project, chatId, mid)
      if (old && old !== mid) await this.enqueue(chatId, () => this.bot.api.deleteMessage(chatId, old).catch(() => false))
    }
  }

  /** Project card buttons: P:l = open the chat picker, P:s = show a chat, P:f = follow the latest chat, P:c = close, P:r = refresh. */
  private async onProjectCardAction(chatId: number, action: string, s: Session, fromCard: boolean): Promise<string | undefined> {
    const project = projectKey(s)
    if (!this.registry.getProjectTopic(project, chatId)) return 'This project has no topic yet'
    switch (action) {
      case 'l':
        await this.updateProjectCard(project, s, false, chatId, true)
        return undefined
      case 's': {
        const latest = this.shownSession(project, chatId, this.projectSessions(project)).session
        const follow = !isLive(s) || (latest?.id === s.id && !this.registry.getProjectTopic(project, chatId)?.selectedSessionId)
        this.registry.setProjectSelection(project, chatId, follow ? null : s.id)
        await this.updateProjectCard(project, s, !fromCard, chatId)
        return isLive(s) ? `Showing #${s.ref}` : `#${s.ref} has ended`
      }
      case 'f':
        this.registry.setProjectSelection(project, chatId, null)
        await this.updateProjectCard(project, s, false, chatId)
        return 'Following the latest chat'
      default:
        await this.updateProjectCard(project, s, false, chatId)
        return undefined
    }
  }

  private shouldNotify(s?: Session): boolean {
    return this.config.NOTIFY_WHEN_PRESENT || this.controller.getRemoteMode() === 'away' || s?.meta.remote === true
  }

  private dedupe(key: string, windowMs = 10_000): boolean {
    const now = Date.now()
    const last = this.noticeAt.get(key) ?? 0
    if (now - last < windowMs) return false
    this.noticeAt.set(key, now)
    return true
  }

  private quickReplyKeyboard(s: Session): InlineKeyboard {
    const kb = new InlineKeyboard()
    this.config.QUICK_REPLIES.forEach((q, n) => kb.text(`▶️ ${truncate(q, 30)}`, `s:q:${s.ref}:${n}`).row())
    return kb.text('➕ Send instruction', `s:p:${s.ref}`).text('📌 Show this chat', `P:s:${s.ref}`)
  }

  // ---------- live progress (drafts) ----------

  /** Streams the latest activity as a temporary draft bubble in the session's topic (Bot API sendMessageDraft). */
  private async sendDraft(s: Session): Promise<void> {
    const now = Date.now()
    if (now - (this.draftAt.get(s.id) ?? 0) < DRAFT_INTERVAL_MS) return
    this.draftAt.set(s.id, now)
    const recent = this.registry.recentActivity(s.id, 3)
    if (!recent.length) return
    const text = [`⚙️ <b>${sessionTitle(s)}</b> is working…`, ...recent.reverse().map((a) => `• <i>${e(truncate(a.text, 160))}</i>`)].join('\n')
    for (const chatId of this.chats) {
      const thread = await this.threadFor(s, chatId)
      await this.enqueue(chatId, async () => {
        try {
          await this.bot.api.sendMessageDraft(chatId, s.ref, text, { message_thread_id: thread, parse_mode: 'HTML' })
        } catch (err) {
          if (err instanceof GrammyError && (err.error_code === 404 || /method|not (supported|available)/i.test(err.description))) {
            this.draftsEnabled = false
            this.log.warn({ err: err.description }, 'live drafts unavailable; falling back to editing the session card')
            return
          }
          if (err instanceof GrammyError && err.error_code !== 429) return void this.log.debug({ err: err.description }, 'draft update skipped')
          throw err
        }
      })
    }
  }

  // ---------- registry events ----------

  private onSession(s: Session, prev: SessionStatus | null): void {
    this.scheduleDashboard()
    if (prev === null) {
      this.scheduleProjectCard(s, this.shouldNotify(s))
      return
    }
    if (prev !== s.status) {
      this.scheduleCard(s.id, 700)
      setTimeout(() => void this.lifecycleNotice(s.id, prev), 1200)
      return
    }
    const mode = this.config.PROGRESS_NOTIFICATIONS
    if (mode === 'off') return
    if (mode === 'draft' && this.draftsEnabled) {
      if (s.status === 'WORKING' && this.shouldNotify(s)) void this.sendDraft(s)
      return
    }
    const now = Date.now()
    if (now - (this.progressAt.get(s.id) ?? 0) < this.config.PROGRESS_MIN_INTERVAL_SEC * 1000) return
    this.progressAt.set(s.id, now)
    if (mode === 'edit' || mode === 'draft') this.scheduleCard(s.id, 0)
    else if (this.shouldNotify(s) && s.status === 'WORKING') {
      const last = this.registry.recentActivity(s.id, 1)[0]
      if (last) void this.broadcastSession(s, `⚙️ ${sessionTitle(s)} · <i>${e(truncate(last.text, 300))}</i>`, { silent: true })
    }
  }

  private async lifecycleNotice(sessionId: string, prev: SessionStatus): Promise<void> {
    const s = this.registry.getSession(sessionId)
    if (!s || s.status === prev || !this.shouldNotify(s)) return
    if (!this.dedupe(`${s.id}:${s.status}`)) return
    const duration = formatDuration((s.endedAt ?? Date.now()) - s.startedAt)
    const cardBtn = new InlineKeyboard().text('📌 Show this chat', `P:s:${s.ref}`)
    const away = this.controller.getRemoteMode() === 'away'
    // Chats hidden behind the project card's chat picker don't post routine notices.
    if ((s.status === 'COMPLETED' || s.status === 'STOPPED') && !this.chats.some((c) => this.isShown(s, c))) return
    switch (s.status) {
      case 'COMPLETED':
        await this.broadcastSession(s, `✅ <b>Session completed</b> · ${sessionTitle(s)}\nDuration ${duration}${s.lastResponse ? `\n\n${e(truncate(s.lastResponse, 1200))}` : ''}`, { kb: cardBtn, silent: true })
        break
      case 'FAILED':
        await this.broadcastSession(s, `❌ <b>Session failed</b> · ${sessionTitle(s)}\n${e(truncate(s.errorDetails ?? 'Unknown error', 1200))}`, { kb: cardBtn })
        break
      case 'STOPPED':
        await this.broadcastSession(s, `⏹ <b>Agent stopped</b> · ${sessionTitle(s)}\n<i>The current turn was interrupted; the session itself may still be open on the Mac.</i>`, { kb: cardBtn, silent: true })
        break
      case 'DISCONNECTED':
        await this.broadcastSession(s, `🔌 <b>Session disconnected</b> · ${sessionTitle(s)}\n<i>The Copilot host process is gone (terminal or VS Code closed?).</i>`, { kb: cardBtn, silent: !away })
        break
      case 'WAITING_FOR_INPUT': {
        if (s.pendingInteractionId) return
        if (typeof s.meta.localQuestion === 'string' && prev === 'WORKING' && !away) {
          await this.broadcastSession(s, `❓ <b>Copilot asks</b> (answer on the Mac) · ${sessionTitle(s)}\n${e(truncate(s.meta.localQuestion, 1500))}\n\n<i>Use /away to answer questions from Telegram.</i>`, { kb: cardBtn })
          return
        }
        await this.broadcastSession(
          s,
          `💬 <b>Turn complete</b> · ${sessionTitle(s)} (${duration})${s.lastResponse ? `\n\n${e(truncate(s.lastResponse, 1500))}` : ''}\n\n<i>The session is idle at the Mac prompt. Instructions are queued and delivered when the session runs again — no public API can wake an idle session. Use /away so future turns stay open for remote instructions.</i>`,
          { kb: this.quickReplyKeyboard(s) },
        )
        break
      }
      case 'WAITING_FOR_APPROVAL':
        if (s.pendingInteractionId) return
        await this.broadcastSession(
          s,
          `🔐 <b>Waiting for approval on the Mac</b> · ${sessionTitle(s)}${typeof s.meta.localPrompt === 'string' ? `\n${e(truncate(s.meta.localPrompt, 800))}` : ''}${away ? '' : '\n\n<i>Switch to away mode to approve future requests from here.</i>'}`,
          { kb: new InlineKeyboard().text('🏃 Switch to away mode', 'm:a').text('📌 Show this chat', `P:s:${s.ref}`), silent: !away },
        )
        break
      default:
        break
    }
  }

  private async onInteraction(i: Interaction): Promise<void> {
    this.scheduleDashboard()
    const s = this.registry.getSession(i.sessionId)
    if (!s) return
    this.scheduleCard(s.id, 500)
    const messages = this.registry.getInteractionMessages(i.id)
    const text = renderInteraction(i, s)
    const kb = interactionKeyboard(i, s, this.confirmDanger.has(i.id), this.config.QUICK_REPLIES)
    if (i.state === 'pending' && Object.keys(messages).length === 0) {
      for (const chatId of this.chats) {
        const mid = await this.sendToSession(s, chatId, text, { kb })
        if (mid) this.registry.setInteractionMessage(i.id, chatId, mid)
      }
      return
    }
    if (i.state !== 'pending') {
      this.confirmDanger.delete(i.id)
      const ack = this.interactionAcks.get(i.id)
      if (ack && (i.state === 'delivered' || i.state === 'failed' || i.state === 'expired' || i.state === 'cancelled')) {
        this.interactionAcks.delete(i.id)
        // Only held turns ("idle") turn the answer into a prompt delivery event; other answers never will.
        if (i.kind !== 'idle' || i.state !== 'delivered') ack.matched = true
        void this.finishAck(ack, i.state === 'delivered' ? '👍' : '🤷')
      }
    }
    for (const [chatId, mid] of Object.entries(messages)) {
      await this.editOrSend(Number(chatId), mid, text, kb, s)
    }
  }

  private onPrompt(p: QueuedPrompt): void {
    if (p.state === 'queued') return
    const s = this.registry.getSession(p.sessionId)
    if (!s) return
    this.scheduleCard(s.id, 500)
    const ack = (this.promptAcks.get(s.id) ?? []).find((a) => !a.matched && a.text === p.text.trim() && Date.now() - a.at < ACK_TTL_MS)
    if (ack) {
      ack.matched = true
      void this.finishAck(ack, p.state === 'delivered' ? '👍' : '🤷')
      if (p.state === 'delivered') return
    }
    const icon = p.state === 'delivered' ? '📬 <b>Instruction delivered</b>' : p.state === 'cancelled' ? '🚫 <b>Instruction not delivered</b>' : '⚠️ <b>Instruction failed</b>'
    void this.broadcastSession(s, `${icon} · ${sessionTitle(s)}\n“${e(truncate(p.text, 300))}”\n<i>${e(p.via ?? '')}</i>`, { silent: true })
  }

  private async react(t: ReactionTarget, emoji: '👍' | '👀' | '🤷'): Promise<void> {
    await this.enqueue(t.chatId, () => this.bot.api.setMessageReaction(t.chatId, t.messageId, [{ type: 'emoji', emoji }]))
  }

  // ---------- dashboard (pinned widget or text) ----------

  private dashboardRef(chatId: number): DashboardRef | null {
    const raw = this.registry.getSetting(`dashboard:${chatId}`)
    if (!raw) return null
    try {
      return JSON.parse(raw) as DashboardRef
    } catch {
      return null
    }
  }

  /** One dashboard row per project: the chat that needs you, else the one shown in its topic, else the latest. */
  private dashboardItems(chatId: number): DashboardSession[] {
    const byProject = new Map<string, Session[]>()
    for (const x of this.registry.listSessions({ activeOnly: true, limit: 200 })) {
      if (!isLive(x) && this.topicsEnabled) continue
      const key = this.topicsEnabled ? projectKey(x) : x.id
      byProject.set(key, [...(byProject.get(key) ?? []), x])
    }
    return [...byProject.entries()].map(([key, list]) => {
      const sorted = list.sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      const session = this.topicsEnabled ? (this.shownSession(key, chatId, sorted, true).session ?? sorted[0]!) : sorted[0]!
      return {
        session,
        pending: session.pendingInteractionId ? this.registry.getInteraction(session.pendingInteractionId) : null,
        threadId: this.projectThread(session, chatId),
        others: sorted.length - 1,
      }
    })
  }

  private dashboardState(chatId: number): string {
    const message = this.dashboardMessage && this.dashboardMessage.until > Date.now() ? this.dashboardMessage.text : undefined
    const ended = this.cleanableTopics().filter((t) => t.chatId === chatId).length
    return JSON.stringify(buildDashboardState(this.dashboardItems(chatId), this.controller.getRemoteMode(), ended, message))
  }

  /** Sends a new pinned dashboard (replacing the old one). */
  private async sendDashboard(chatId: number): Promise<void> {
    if (this.config.TELEGRAM_DASHBOARD === 'off') return
    const old = this.dashboardRef(chatId)
    let ref: DashboardRef | null = null
    if (this.widgetsEnabled) {
      const state = this.dashboardState(chatId)
      const msg = await this.enqueue(chatId, async () => {
        try {
          return await this.bot.api.sendWidget(chatId, dashboardWidgetHtml(this.botUsername), {
            chat_data: state,
            allow_queries: true,
            caption: this.topicsEnabled ? 'Tap a session to open its project topic' : 'Copilot Remote dashboard',
            disable_notification: true,
          })
        } catch (err) {
          if (err instanceof GrammyError && err.error_code !== 429) {
            this.widgetsEnabled = false
            this.log.warn({ err: err.description }, 'dashboard widget unavailable; using a text dashboard')
            return undefined
          }
          throw err
        }
      })
      if (msg) {
        ref = { id: msg.message_id, kind: 'widget' }
        this.dashboardPushed.set(chatId, stripTime(state))
      }
    }
    if (!ref) {
      const items = this.dashboardItems(chatId)
      const mode = this.controller.getRemoteMode()
      const msg = await this.enqueue(chatId, () =>
        this.bot.api.sendMessage(chatId, renderTextDashboard(items, mode), {
          parse_mode: 'HTML',
          reply_markup: textDashboardKeyboard(items, mode, this.botUsername),
          disable_notification: true,
        }),
      )
      if (msg) ref = { id: msg.message_id, kind: 'text' }
    }
    if (!ref) return
    this.registry.setSetting(`dashboard:${chatId}`, JSON.stringify(ref))
    await this.enqueue(chatId, () => this.bot.api.pinChatMessage(chatId, ref.id, { disable_notification: true }))
    if (old && old.id !== ref.id) await this.enqueue(chatId, () => this.bot.api.deleteMessage(chatId, old.id).catch(() => this.bot.api.unpinChatMessage(chatId, old.id)))
  }

  private async updateDashboard(chatId: number): Promise<void> {
    const ref = this.dashboardRef(chatId)
    if (!ref) return
    let gone = false
    if (ref.kind === 'widget') {
      const state = this.dashboardState(chatId)
      if (this.dashboardPushed.get(chatId) === stripTime(state)) return
      await this.enqueue(chatId, async () => {
        try {
          await this.bot.api.editMessageWidgetData(chatId, ref.id, { chat_data: state })
        } catch (err) {
          if (err instanceof GrammyError && /not modified/.test(err.description)) return
          if (err instanceof GrammyError && /not found|can't be edited|MESSAGE_ID_INVALID/i.test(err.description)) {
            gone = true
            return
          }
          throw err
        }
        this.dashboardPushed.set(chatId, stripTime(state))
      })
    } else {
      const items = this.dashboardItems(chatId)
      const mode = this.controller.getRemoteMode()
      const text = renderTextDashboard(items, mode)
      const kb = textDashboardKeyboard(items, mode, this.botUsername)
      // The header carries a clock; compare without it so progress ticks don't re-edit an unchanged dashboard.
      const key = `${text.slice(text.indexOf('\n'))}${JSON.stringify(kb.inline_keyboard)}`
      if (this.dashboardPushed.get(chatId) === key) return
      const id = await this.editOrSend(chatId, ref.id, text, kb, undefined, true)
      if (id) this.dashboardPushed.set(chatId, key)
      if (id && id !== ref.id) this.registry.setSetting(`dashboard:${chatId}`, JSON.stringify({ id, kind: 'text' }))
    }
    if (gone) this.registry.setSetting(`dashboard:${chatId}`, '')
  }

  private scheduleDashboard(): void {
    if (this.dashboardTimer || this.config.TELEGRAM_DASHBOARD === 'off') return
    this.dashboardTimer = setTimeout(() => {
      this.dashboardTimer = null
      for (const chatId of this.chats) void this.updateDashboard(chatId)
    }, DASHBOARD_DEBOUNCE_MS)
  }

  private setDashboardMessage(text: string): void {
    this.dashboardMessage = { text, until: Date.now() + DASHBOARD_MESSAGE_TTL_MS }
    this.dashboardPushed.clear()
    this.scheduleDashboard()
  }

  /** Requests from the dashboard widget: answer at once (15 s limit), act, then push the new state. */
  private setupWidgetQueries(): void {
    this.bot.on('widget_query', async (ctx) => {
      const q = ctx.widgetQuery
      await ctx.answerWidgetQuery().catch(() => undefined)
      const chatId = q.chat?.id
      if (!chatId || this.dashboardRef(chatId)?.id !== q.message_id) return
      void this.handleWidgetAction(chatId, q.data).catch((err) => this.log.error({ err }, 'widget action failed'))
    })
  }

  private async handleWidgetAction(chatId: number, data: string): Promise<void> {
    const [op, ref, check] = data.split(':')
    switch (op) {
      case 'r':
        this.dashboardPushed.delete(chatId)
        return this.updateDashboard(chatId)
      case 'm': {
        const mode = ref === 'a' ? 'away' : 'present'
        this.controller.setRemoteMode(mode, 'telegram')
        return this.setDashboardMessage(mode === 'away' ? '🏃 Away: approvals come here' : '💻 Present: answer on the Mac')
      }
      case 'a':
      case 'd': {
        const s = ref ? this.registry.findSession(ref) : null
        const i = s?.pendingInteractionId ? this.registry.getInteraction(s.pendingInteractionId) : null
        if (!s || !i || i.state !== 'pending' || i.kind !== 'permission' || interactionCheck(i) !== check) {
          return this.setDashboardMessage('That request is no longer pending')
        }
        if (op === 'a' && (i.dangerous || i.localOnly)) return this.setDashboardMessage(`#${s.ref}: open the topic to confirm`)
        this.setDashboardMessage(`#${s.ref}: ${op === 'a' ? 'approving' : 'denying'}…`)
        const r = await this.controller.respond(i.id, op === 'a' ? { type: 'approve', scope: 'once' } : { type: 'deny' })
        return this.setDashboardMessage(`#${s.ref}: ${r.outcome === 'delivered' ? (op === 'a' ? '✅ approved' : '❌ denied') : r.message}`)
      }
      case 'c': {
        const n = await this.cleanupTopics()
        return this.setDashboardMessage(`🧹 Removed ${n} idle topic(s)`)
      }
    }
  }

  /** Project topics with no live session, plus any per-session topics left over from older versions. */
  private cleanableTopics(): RemovableTopic[] {
    const live = new Set(this.registry.listSessions({ activeOnly: true, limit: 500 }).filter(isLive).map(projectKey))
    return [
      ...this.registry
        .listProjectTopics()
        .filter((t) => !live.has(t.project))
        .map((t) => ({ chatId: t.chatId, threadId: t.threadId, remove: () => this.registry.removeProjectTopic(t.project, t.chatId) })),
      ...this.legacyTopics(),
    ]
  }

  private legacyTopics(): RemovableTopic[] {
    return this.registry.legacyTopics().map((t) => ({ chatId: t.chatId, threadId: t.threadId, remove: () => this.registry.removeTopic(t.sessionId, t.chatId) }))
  }

  private async deleteTopics(topics: RemovableTopic[]): Promise<number> {
    let removed = 0
    for (const t of topics) {
      if (!this.chats.includes(t.chatId)) continue
      const ok = await this.enqueue(t.chatId, async () => {
        try {
          return await this.bot.api.deleteForumTopic(t.chatId, t.threadId)
        } catch (err) {
          if (this.isThreadGone(err)) return true
          throw err
        }
      })
      if (ok) {
        t.remove()
        removed++
      }
    }
    this.scheduleDashboard()
    return removed
  }

  private cleanupTopics(): Promise<number> {
    return this.deleteTopics(this.cleanableTopics())
  }

  /** Older versions created one topic per session; replace them with one topic per project. */
  private async removeLegacyTopics(): Promise<void> {
    const legacy = this.legacyTopics()
    if (!legacy.length) return
    const n = await this.deleteTopics(legacy)
    this.log.info({ removed: n }, 'removed per-session topics (sessions are now grouped by project)')
    const seen = new Set<string>()
    for (const s of this.registry.listSessions({ activeOnly: true, limit: 200 }).filter(isLive)) {
      if (seen.has(projectKey(s))) continue
      seen.add(projectKey(s))
      this.scheduleProjectCard(s, true)
    }
  }

  // ---------- incoming ----------

  private setupMiddleware(): void {
    this.bot.use(async (ctx, next) => {
      const uid = ctx.from?.id
      // Topic and pin service messages in the bot chat are attributed to the bot itself.
      if (uid === this.bot.botInfo.id) return
      if (!uid || !this.allowed.has(uid) || ctx.chat?.type !== 'private') {
        this.log.warn({ userId: uid, chatType: ctx.chat?.type }, 'rejected update from non-allowlisted user/chat')
        if (ctx.widgetQuery) await ctx.answerWidgetQuery().catch(() => undefined)
        return
      }
      if (!this.limiter.take(String(uid))) {
        if (ctx.widgetQuery) await ctx.answerWidgetQuery().catch(() => undefined)
        else if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: 'Slow down — rate limited.' }).catch(() => undefined)
        else await ctx.reply('⏳ Rate limited. Try again in a few seconds.').catch(() => undefined)
        return
      }
      await next()
    })
  }

  /**
   * The session a message in a project topic is meant for: the session of the bot message it replies to (#ref),
   * else the chat shown on the project card (picked, or the most recently active one).
   */
  private topicSession(ctx: Context): Session | null {
    const msg = ctx.msg
    if (!this.topicsEnabled || !msg?.is_topic_message || !msg.message_thread_id || !ctx.chat) return null
    const project = this.registry.findProjectByThread(ctx.chat.id, msg.message_thread_id)
    if (!project) return this.registry.findSessionByTopic(ctx.chat.id, msg.message_thread_id)
    const quoted = msg.reply_to_message
    const quotedText = quoted?.from?.id === this.bot.botInfo.id ? (quoted.text ?? quoted.caption ?? '') : ''
    // The project card lists every session, so a reply to it doesn't pick one.
    const ref = quotedText.startsWith('📁') ? undefined : quotedText.match(/#(\d+)\b/)?.[1]
    if (ref) {
      const s = this.registry.findSession(ref)
      if (s && projectKey(s) === project) return s
    }
    return (
      this.shownSession(project, ctx.chat.id).session ?? this.registry.listSessions({ limit: 200 }).find((x) => projectKey(x) === project) ?? null
    )
  }

  private parseArgs(ctx: Context): { token: string | null; text: string } {
    const raw = (typeof ctx.match === 'string' ? ctx.match : '').trim()
    const idx = raw.search(/\s/)
    if (!raw) return { token: null, text: '' }
    if (idx === -1) return { token: raw, text: '' }
    return { token: raw.slice(0, idx), text: raw.slice(idx).trim() }
  }

  /** Inside a session topic, commands may omit the session ID (and the whole argument string is the message). */
  private sessionArgs(ctx: Context): { session: Session | null; text: string; explicit: boolean } {
    const { token, text } = this.parseArgs(ctx)
    const inTopic = this.topicSession(ctx)
    if (token) {
      const found = this.registry.findSession(token)
      if (found && (!inTopic || found.id === inTopic.id || /^#?\d+$/.test(token))) return { session: found, text, explicit: true }
      if (inTopic) return { session: inTopic, text: [token, text].filter(Boolean).join(' '), explicit: false }
    }
    return { session: inTopic, text: '', explicit: false }
  }

  private resolveSession(ctx: Context): { session: Session | null; text: string } {
    const { session, text } = this.sessionArgs(ctx)
    if (session) return { session, text }
    const { token } = this.parseArgs(ctx)
    if (!token) void ctx.reply('Please specify a session: the short number from /sessions, e.g. <code>12</code> (or use the command inside the session topic).', { parse_mode: 'HTML' })
    else void ctx.reply(`Session <code>${e(truncate(token, 60))}</code> not found. Use /sessions.`, { parse_mode: 'HTML' })
    return { session: null, text: '' }
  }

  private formatResult(r: DeliveryResult): string {
    const icon = { delivered: '📬', queued: '📨', unsupported: '🚫', failed: '⚠️', not_found: '❓' }[r.outcome]
    return `${icon} ${e(r.message)}`
  }

  private replyKeyboard(): Keyboard {
    return new Keyboard().text(KB_DASHBOARD).text(KB_AWAY).text(KB_PRESENT).resized().persistent()
  }

  private async setMode(ctx: Context, mode: 'away' | 'present'): Promise<void> {
    this.controller.setRemoteMode(mode, 'telegram')
    await ctx.reply(
      mode === 'away'
        ? '🏃 <b>Away mode</b>: approvals, questions and end-of-turn holds are routed to Telegram.'
        : '💻 <b>Present mode</b>: answer prompts on the Mac. Telegram keeps monitoring.',
      { parse_mode: 'HTML', disable_notification: true },
    )
  }

  private setupCommands(): void {
    const bot = this.bot
    bot.command('start', async (ctx) => {
      await ctx.reply(
        `👋 <b>Copilot Remote</b> is connected to your Mac.\n\n${renderHealth(this.controller.health())}\n\n${
          this.topicsEnabled
            ? 'Each project gets its own topic with one card listing its sessions. Type in it to talk to the latest session, or reply to a #N message to pick one.'
            : 'Use /sessions to see running agents.'
        } /help lists all commands.`,
        { parse_mode: 'HTML', reply_markup: this.replyKeyboard() },
      )
      await this.sendDashboard(ctx.chat.id)
    })
    bot.command('help', (ctx) => ctx.reply(HELP_TEXT, { parse_mode: 'HTML' }))
    bot.command('dashboard', async (ctx) => {
      if (this.config.TELEGRAM_DASHBOARD === 'off') return void ctx.reply('The dashboard is disabled (TELEGRAM_DASHBOARD=off). Use /sessions.')
      await this.sendDashboard(ctx.chat.id)
    })
    bot.command('cleanup', async (ctx) => {
      if (!this.topicsEnabled) return void ctx.reply('Topics are off; nothing to clean up.')
      const n = await this.cleanupTopics()
      await ctx.reply(`🧹 Removed ${n} topic(s) of projects with no live sessions.`, { disable_notification: true })
    })
    bot.command('sessions', async (ctx) => {
      const chatId = ctx.chat.id
      const sessions = this.registry.listSessions({ activeOnly: true, limit: 20 })
      const kb = new InlineKeyboard()
      sessions.slice(0, 12).forEach((s, n) => {
        const label = `#${s.ref} ${truncate(s.repoName ?? '?', 18)}`
        const thread = this.projectThread(s, chatId)
        if (thread) kb.url(label, `https://t.me/${this.botUsername}/${thread}`)
        else kb.text(label, `s:r:${s.ref}`)
        if (n % 2 === 1) kb.row()
      })
      await ctx.reply(renderSessionList(sessions, this.controller.getRemoteMode()), { parse_mode: 'HTML', reply_markup: kb })
    })
    bot.command('status', async (ctx) => {
      const { session } = this.sessionArgs(ctx)
      if (session) return this.sendCardTo(ctx.chat.id, session)
      if (this.parseArgs(ctx).token) return void this.resolveSession(ctx)
      const sessions = this.registry.listSessions({ activeOnly: true, limit: 20 })
      const pending = this.registry.pendingInteractions()
      await ctx.reply(
        `<b>Status</b>\n${renderHealth(this.controller.health())}\nPending interactions: ${pending.length}\n\n${renderSessionList(sessions, this.controller.getRemoteMode())}`,
        { parse_mode: 'HTML', reply_markup: this.modeKeyboard(this.controller.getRemoteMode()) },
      )
    })
    bot.command('reply', async (ctx) => {
      const { session: s, text } = this.resolveSession(ctx)
      if (!s) return
      if (!text) return void this.askForText(ctx.chat.id, this.replyTargetFor(s), `Reply to ${sessionTitle(s)}`, s)
      await ctx.reply(this.formatResult(await this.replyToSession(s, text)), { parse_mode: 'HTML' })
    })
    bot.command('prompt', async (ctx) => {
      const { session: s, text } = this.resolveSession(ctx)
      if (!s) return
      if (!text) return void this.askForText(ctx.chat.id, { kind: 'prompt', sessionId: s.id, expires: 0 }, `Instruction for ${sessionTitle(s)}`, s)
      await ctx.reply(this.formatResult(await this.controller.sendPrompt(s.id, text)), { parse_mode: 'HTML' })
    })
    bot.command('vscode_chat', async (ctx) => {
      const { session: s, text } = this.resolveSession(ctx)
      if (!s) return
      if (!text) return void ctx.reply('Usage: /vscode_chat &lt;id&gt; &lt;message&gt;', { parse_mode: 'HTML' })
      await ctx.reply(this.formatResult(await this.controller.sendToVscodeChat(s.id, text)), { parse_mode: 'HTML' })
    })
    bot.command('new', async (ctx) => {
      const raw = (typeof ctx.match === 'string' ? ctx.match : '').trim()
      const inTopic = this.topicSession(ctx)
      if (inTopic) {
        if (!canLaunchIn(inTopic)) return void ctx.reply('Sessions can only be started in local projects (not cloud tasks).')
        if (!raw) return void this.askForText(ctx.chat.id, { kind: 'new', repoPath: inTopic.repoPath!, expires: 0 }, `New session in <b>${e(inTopic.repoName ?? inTopic.repoPath!)}</b>`, inTopic)
        return this.launch(ctx, inTopic.repoPath!, raw)
      }
      const projects = this.launchableProjects()
      if (!projects.length) return void ctx.reply('No known projects yet. Run Copilot once in a project on the Mac, then it can be started from here.')
      const { token, text } = this.parseArgs(ctx)
      const named = token ? projects.find((p) => (p.repoName ?? '').toLowerCase() === token.toLowerCase()) : undefined
      if (named && text) return this.launch(ctx, named.repoPath!, text)
      const prompt = named ? '' : raw
      const kb = new InlineKeyboard()
      for (const [n, p] of (named ? [named] : projects).entries()) {
        kb.text(`📁 ${truncate(p.repoName ?? p.repoPath!, 28)}`, prompt ? `n:${this.offerLaunch(p.repoPath!, prompt)}` : `N:${p.ref}`)
        if (n % 2 === 1) kb.row()
      }
      await ctx.reply(prompt ? 'Start a new Copilot CLI session with this message in which project?' : 'Start a new Copilot CLI session in which project?', { reply_markup: kb })
    })
    bot.command('stop', async (ctx) => {
      const { session: s } = this.resolveSession(ctx)
      if (!s) return
      await ctx.reply(`Stop the agent in ${sessionTitle(s)}?`, {
        parse_mode: 'HTML',
        reply_markup: new InlineKeyboard().text(`⏹ Yes, stop #${s.ref}`, `s:X:${s.ref}`).text('Cancel', 'x'),
      })
    })
    bot.command('logs', async (ctx) => {
      const { session: s } = this.resolveSession(ctx)
      if (s) await ctx.reply(renderLogs(s, this.registry.recentActivity(s.id, 30)), { parse_mode: 'HTML' })
    })
    bot.command('away', (ctx) => this.setMode(ctx, 'away'))
    bot.command(['present', 'back'], (ctx) => this.setMode(ctx, 'present'))
    bot.command('allowall', async (ctx) => {
      const arg = (typeof ctx.match === 'string' ? ctx.match : '').trim().toLowerCase()
      const on = arg === 'on' ? true : arg === 'off' ? false : !this.controller.getAllowAll()
      this.controller.setAllowAll(on)
      await ctx.reply(
        on
          ? '✅ <b>Allow all</b> is on: in away mode tool calls are auto-approved. Dangerous commands and sandbox escapes still ask here.'
          : '🔐 <b>Allow all</b> is off: in away mode every tool approval is routed to Telegram.',
        { parse_mode: 'HTML', disable_notification: true },
      )
    })
  }

  private modeKeyboard(mode: string): InlineKeyboard {
    return mode === 'away'
      ? new InlineKeyboard().text('💻 Switch to present mode', 'm:p')
      : new InlineKeyboard().text('🏃 Switch to away mode', 'm:a')
  }

  private replyTargetFor(s: Session): ReplyTarget {
    const pending = s.pendingInteractionId ? this.registry.getInteraction(s.pendingInteractionId) : null
    if (pending?.state === 'pending' && pending.kind !== 'permission') return { kind: 'answer', interactionId: pending.id, expires: 0 }
    return { kind: 'prompt', sessionId: s.id, expires: 0 }
  }

  private async replyToSession(s: Session, text: string): Promise<DeliveryResult> {
    const target = this.replyTargetFor(s)
    if (target.kind === 'answer') {
      const i = this.registry.getInteraction(target.interactionId)!
      return this.controller.respond(i.id, i.kind === 'idle' ? { type: 'prompt', text } : { type: 'answer', text })
    }
    return this.controller.sendPrompt(s.id, text)
  }

  /** Folders sessions can be started in: the project of each recent local session, newest first. */
  private launchableProjects(): Session[] {
    const seen = new Set<string>()
    const out: Session[] = []
    for (const s of this.registry.listSessions({ limit: 200 })) {
      if (!canLaunchIn(s) || seen.has(s.repoPath!)) continue
      seen.add(s.repoPath!)
      out.push(s)
    }
    return out.slice(0, 10)
  }

  private offerLaunch(repoPath: string, text: string): string {
    const now = Date.now()
    for (const [k, o] of this.launchOffers) if (o.expires < now) this.launchOffers.delete(k)
    const key = (++this.launchOfferSeq).toString(36)
    this.launchOffers.set(key, { repoPath, text, expires: now + LAUNCH_OFFER_TTL_MS })
    return key
  }

  /** Starts a headless Copilot CLI session in the folder (resuming `resume` when it's an ended CLI session). */
  private async launch(ctx: Context, repoPath: string, text: string, resume?: Session): Promise<void> {
    if (ctx.message) await this.react({ chatId: ctx.chat!.id, messageId: ctx.message.message_id }, '👀')
    const r = await this.controller.startSession({ repoPath, text, resumeSessionId: resume?.id })
    if (ctx.message) await this.react({ chatId: ctx.chat!.id, messageId: ctx.message.message_id }, r.ok ? '👍' : '🤷')
    const thread = r.session ? this.projectThread(r.session, ctx.chat!.id) : null
    const kb = thread && thread !== ctx.msg?.message_thread_id ? new InlineKeyboard().url('📂 Open project topic', `https://t.me/${this.botUsername}/${thread}`) : undefined
    await ctx.reply(this.formatResult(r), { parse_mode: 'HTML', reply_markup: kb, disable_notification: r.ok })
  }

  private async sendCardTo(chatId: number, s: Session): Promise<void> {
    const { text, kb } = this.cardParts(s)
    const mid = await this.sendToSession(s, chatId, text, { kb, silent: true })
    if (mid) this.registry.setCardMessage(s.id, chatId, mid)
  }

  private async askForText(chatId: number, target: ReplyTarget, label: string, s?: Session): Promise<void> {
    const thread = s ? await this.threadFor(s, chatId) : undefined
    const hint = 'Reply to this message with your text.'
    const msg = await this.enqueue(chatId, () =>
      this.bot.api.sendMessage(chatId, `✍️ <b>${label}</b>\n<i>${hint}</i>`, {
        parse_mode: 'HTML',
        message_thread_id: thread,
        reply_markup: { force_reply: true, input_field_placeholder: 'Type your message…' },
      }),
    )
    if (msg) this.replyTargets.set(`${chatId}:${msg.message_id}`, { ...target, expires: Date.now() + 3_600_000 })
  }

  private setupCallbacks(): void {
    this.bot.on('callback_query:data', async (ctx) => {
      const data = ctx.callbackQuery.data
      const [scope, action, id, extra] = data.split(':')
      const chatId = ctx.chat?.id
      if (!chatId) return
      const answer = (text?: string) => ctx.answerCallbackQuery(text ? { text: truncate(text, 190) } : undefined).catch(() => undefined)

      if (data === 'x') {
        await answer('Cancelled')
        await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined)
        return
      }
      if (scope === 'm') {
        const mode = action === 'a' ? 'away' : 'present'
        this.controller.setRemoteMode(mode, 'telegram')
        await answer(`Mode: ${mode}`)
        if (this.dashboardRef(chatId)?.id !== ctx.callbackQuery.message?.message_id) {
          await ctx.editMessageReplyMarkup({ reply_markup: this.modeKeyboard(mode) }).catch(() => undefined)
        }
        return
      }
      if (scope === 'P' && action && id) {
        const s = this.registry.findSession(id)
        if (!s) return void answer('Chat not found')
        const fromCard = ctx.callbackQuery.message?.message_id === this.registry.getProjectTopic(projectKey(s), chatId)?.cardMessageId
        return void answer(await this.onProjectCardAction(chatId, action, s, fromCard))
      }
      if (scope === 'n' && action) {
        const offer = this.launchOffers.get(action)
        if (!offer || offer.expires < Date.now()) return void answer('This offer expired; send the message again')
        this.launchOffers.delete(action)
        await answer('Starting a new session…')
        await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined)
        return this.launch(ctx, offer.repoPath, offer.text)
      }
      if (scope === 'N' && action) {
        const s = this.registry.findSession(action)
        if (!s || !canLaunchIn(s)) return void answer('Project not found')
        await answer()
        return this.askForText(chatId, { kind: 'new', repoPath: s.repoPath!, expires: 0 }, `New session in <b>${e(s.repoName ?? s.repoPath!)}</b>`, s)
      }
      if (scope === 'D') {
        await answer()
        this.dashboardPushed.delete(chatId)
        await this.updateDashboard(chatId)
        return
      }
      if (scope === 's' && id) {
        const s = this.registry.findSession(id)
        if (!s) return void answer('Session not found')
        switch (action) {
          case 'r':
            await answer()
            await this.sendCardTo(chatId, s)
            return
          case 'l':
            await answer()
            await ctx.reply(renderLogs(s, this.registry.recentActivity(s.id, 30)), { parse_mode: 'HTML' })
            return
          case 'p':
            await answer()
            await this.askForText(chatId, { kind: 'prompt', sessionId: s.id, expires: 0 }, `Instruction for ${sessionTitle(s)}`, s)
            return
          case 'q': {
            const text = this.config.QUICK_REPLIES[Number(extra)]
            if (!text) return void answer('Unknown option')
            const r = await this.controller.sendPrompt(s.id, text)
            await answer(r.message)
            return
          }
          case 'x':
            await answer()
            await ctx.reply(`Stop the agent in ${sessionTitle(s)}?`, {
              parse_mode: 'HTML',
              reply_markup: new InlineKeyboard().text(`⏹ Yes, stop #${s.ref}`, `s:X:${s.ref}`).text('Cancel', 'x'),
            })
            return
          case 'X': {
            const r = await this.controller.requestStop(s.id)
            await answer(r.message)
            await ctx.editMessageText(this.formatResult(r), { parse_mode: 'HTML' }).catch(() => undefined)
            return
          }
        }
        return
      }
      if (scope === 'i' && id) {
        const i = this.registry.getInteraction(id)
        if (!i) return void answer('Request not found')
        if (i.state !== 'pending') return void answer('This request is no longer pending')
        const s = this.registry.getSession(i.sessionId)!
        let result: DeliveryResult | null = null
        switch (action) {
          case 'a':
            if (i.dangerous) {
              this.confirmDanger.add(i.id)
              await answer('Dangerous operation — confirm to approve')
              await ctx.editMessageReplyMarkup({ reply_markup: interactionKeyboard(i, s, true, this.config.QUICK_REPLIES) }).catch(() => undefined)
              return
            }
            result = await this.controller.respond(i.id, { type: 'approve', scope: 'once' })
            break
          case 'c':
            result = await this.controller.respond(i.id, { type: 'approve', scope: 'once' })
            break
          case 'v':
            this.confirmDanger.delete(i.id)
            await answer('Cancelled')
            await ctx.editMessageReplyMarkup({ reply_markup: interactionKeyboard(i, s, false, this.config.QUICK_REPLIES) }).catch(() => undefined)
            return
          case 'A':
            result = await this.controller.respond(i.id, { type: 'approve', scope: 'session' })
            break
          case 'L': {
            if (i.kind !== 'permission' || i.dangerous || i.localOnly) return void answer('Not available for this request')
            this.controller.setAllowAll(true)
            const others = this.registry
              .pendingInteractions()
              .filter((p) => p.id !== i.id && p.kind === 'permission' && !p.dangerous && !p.localOnly)
            for (const p of others) void this.controller.respond(p.id, { type: 'approve', scope: 'once' })
            const r = await this.controller.respond(i.id, { type: 'approve', scope: 'once' })
            await answer(`⚡ Allow all is on (/allowall off to undo). ${r.message}`)
            return
          }
          case 'd':
            result = await this.controller.respond(i.id, { type: 'deny' })
            break
          case 'm':
            result = await this.controller.respond(i.id, { type: 'local' })
            break
          case 's':
            result = await this.controller.respond(i.id, { type: 'stop' })
            break
          case 'o': {
            const choice = i.choices[Number(extra)]
            if (choice === undefined) return void answer('Unknown option')
            result = await this.controller.respond(i.id, { type: 'answer', text: choice })
            break
          }
          case 'q': {
            const text = this.config.QUICK_REPLIES[Number(extra)]
            if (!text || i.kind !== 'idle') return void answer('Unknown option')
            result = await this.controller.respond(i.id, { type: 'prompt', text })
            break
          }
          case 'r':
            await answer()
            await this.askForText(chatId, { kind: 'answer', interactionId: i.id, expires: 0 }, i.kind === 'idle' ? 'Next instruction' : 'Your answer', s)
            return
        }
        if (result) await answer(result.message)
      }
    })
  }

  private setupText(): void {
    this.bot.on('message:text', async (ctx) => {
      const text = ctx.message.text.trim()
      if (text === KB_DASHBOARD) return this.sendDashboard(ctx.chat.id)
      if (text === KB_AWAY) return this.setMode(ctx, 'away')
      if (text === KB_PRESENT) return this.setMode(ctx, 'present')
      if (text.startsWith('/')) {
        await ctx.reply('Unknown command. See /help.')
        return
      }
      if (!text || text.length > 4000) {
        await ctx.reply('Message must be between 1 and 4000 characters.')
        return
      }
      const replyTo = ctx.message.reply_to_message?.message_id
      const key = replyTo ? `${ctx.chat.id}:${replyTo}` : ''
      const target = key ? this.replyTargets.get(key) : undefined

      if (target && target.expires >= Date.now()) {
        this.replyTargets.delete(key)
        if (target.kind === 'new') return this.launch(ctx, target.repoPath, text)
        const prompted = target.kind === 'prompt' ? this.registry.getSession(target.sessionId) : null
        if (prompted && isEnded(prompted) && canLaunchIn(prompted)) return this.launch(ctx, prompted.repoPath!, text, prompted)
        let result: DeliveryResult
        let ack: Ack | null = null
        if (target.kind === 'answer') {
          const i = this.registry.getInteraction(target.interactionId)
          const session = i ? this.registry.getSession(i.sessionId) : null
          if (!i || i.state !== 'pending') {
            if (session) ack = this.registerAck(ctx, session, text)
            result = session
              ? await this.controller.sendPrompt(session.id, text)
              : { ok: false, outcome: 'not_found', message: 'That request is no longer pending.' }
            if (session && result.ok) result = { ...result, message: `The question was already closed, so this was sent as an instruction instead. ${result.message}` }
          } else {
            if (session) ack = this.registerAck(ctx, session, text, i.id)
            result = await this.controller.respond(i.id, i.kind === 'idle' ? { type: 'prompt', text } : { type: 'answer', text })
          }
        } else {
          const session = this.registry.getSession(target.sessionId)
          if (session) ack = this.registerAck(ctx, session, text)
          result = await this.controller.sendPrompt(target.sessionId, text)
        }
        return this.acknowledge(ctx, ack, result)
      }

      const s = this.topicSession(ctx)
      if (s) {
        if (isEnded(s) && canLaunchIn(s)) return this.launch(ctx, s.repoPath!, text, s)
        const replyTarget = this.replyTargetFor(s)
        const ack = this.registerAck(ctx, s, text, replyTarget.kind === 'answer' ? replyTarget.interactionId : undefined)
        const result = await this.replyToSession(s, text)
        // Idle at the Mac prompt: nothing can wake it, so offer to run the message in a new session instead.
        const idle = result.outcome === 'queued' && s.status === 'WAITING_FOR_INPUT' && !s.pendingInteractionId && canLaunchIn(s)
        const kb = idle ? new InlineKeyboard().text('🚀 Run in a new session instead', `n:${this.offerLaunch(s.repoPath!, text)}`) : undefined
        return this.acknowledge(ctx, ack, result, kb)
      }
      const hint = this.topicsEnabled
        ? 'To talk to an agent, type in its project topic (see the sidebar or 📊 Dashboard), or reply to a bot message that asks for text.'
        : 'To send text to an agent, reply to a bot message that asks for text, or use /reply &lt;id&gt; &lt;message&gt;.'
      // The topic may belong to a session that was cleaned up; fall back to the main chat.
      await ctx.reply(hint, { parse_mode: 'HTML' }).catch(() => ctx.reply(hint, { parse_mode: 'HTML', message_thread_id: undefined }))
    })
  }

  /**
   * Tracks a message typed in a topic until its delivery is confirmed. Registered before delivery starts,
   * because the hook may confirm (and the registry emit) before the controller call returns.
   */
  private registerAck(ctx: Context, s: Session, text: string, interactionId?: string): Ack | null {
    if (!this.topicsEnabled) return null
    const now = Date.now()
    const ack: Ack = { chatId: ctx.chat!.id, messageId: ctx.msg!.message_id, text: text.trim(), at: now, done: false, matched: false }
    const keep = (a: Ack) => !(a.done && a.matched) && now - a.at < ACK_TTL_MS
    this.promptAcks.set(s.id, [...(this.promptAcks.get(s.id) ?? []).filter(keep), ack].slice(-20))
    if (interactionId) this.interactionAcks.set(interactionId, ack)
    return ack
  }

  private async finishAck(ack: Ack, emoji: '👍' | '🤷'): Promise<void> {
    if (ack.done) return
    ack.done = true
    await this.react(ack, emoji)
  }

  /** Confirms a message typed in a topic with a reaction (👍 delivered, 👀 queued, 🤷 failed) instead of a reply. */
  private async acknowledge(ctx: Context, ack: Ack | null, r: DeliveryResult, kb?: InlineKeyboard): Promise<void> {
    const reply = (silent = false) =>
      ctx.reply(this.formatResult(r), { parse_mode: 'HTML', disable_notification: silent, reply_parameters: { message_id: ctx.msg!.message_id }, reply_markup: kb })
    if (!ack) return void (await reply())
    if (r.outcome === 'delivered') return this.finishAck(ack, '👍')
    if (!r.ok) ack.matched = true
    if (r.outcome === 'queued') {
      if (!ack.done) await this.react(ack, '👀')
      const s = this.topicSession(ctx)
      if (!ack.done && s && s.status !== 'WORKING') await reply(true)
      return
    }
    await this.finishAck(ack, '🤷')
    await reply()
  }

  async sendTest(): Promise<number> {
    return this.broadcast(`🧪 <b>Test notification</b>\nCopilot Remote can reach you. ${new Date().toLocaleString()}`)
  }
}

/** Dashboard state without its timestamp, to skip edits that would change nothing visible. */
function stripTime(state: string): string {
  return state.replace(/"t":\d+,/, '')
}
