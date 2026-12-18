import { InlineKeyboard } from 'grammy'
import {
  AGENT_LABEL,
  escapeHtml as e,
  formatDuration,
  formatTime,
  TERMINAL_STATUSES,
  truncate,
  type ActivityEntry,
  type AdapterCapabilities,
  type HealthSnapshot,
  type Interaction,
  type RemoteMode,
  type Session,
  type SessionStatus,
} from '@ctr/core'

export const STATUS_LABEL: Record<SessionStatus, string> = {
  STARTING: '🟡 Starting',
  WORKING: '⚙️ Working',
  WAITING_FOR_INPUT: '💬 Waiting for input',
  WAITING_FOR_APPROVAL: '🔐 Waiting for approval',
  COMPLETED: '✅ Completed',
  FAILED: '❌ Failed',
  STOPPED: '⏹ Stopped',
  DISCONNECTED: '🔌 Disconnected',
}

const SUPPORT_ICON = { supported: '✅', experimental: '🧪', unsupported: '🚫' } as const

export function sessionTitle(s: Session): string {
  return `#${s.ref} · ${e(s.repoName ?? 'unknown repo')}`
}

export function sessionHeader(s: Session): string {
  return `<b>${sessionTitle(s)}</b> — ${AGENT_LABEL[s.agentType]}`
}

export function renderSessionCard(s: Session, caps: AdapterCapabilities, pending: Interaction | null, mode: RemoteMode, queuedCount: number): string {
  const now = Date.now()
  const end = s.endedAt ?? now
  const lines = [
    sessionHeader(s),
    `Status: <b>${STATUS_LABEL[s.status]}</b>${s.status === 'WAITING_FOR_INPUT' && !pending && !TERMINAL_STATUSES.has(s.status) ? ' (turn complete)' : ''}`,
  ]
  if (s.currentTask) lines.push(`Task: <i>${e(truncate(s.currentTask, 300))}</i>`)
  lines.push(`Started ${formatTime(s.startedAt)} · ${formatDuration(end - s.startedAt)} · last activity ${formatTime(s.lastActivityAt)}`)
  if (s.repoPath) lines.push(`Path: <code>${e(truncate(s.repoPath, 120))}</code>`)
  if (pending) lines.push(`Pending: <b>${e(pending.title)}</b>`)
  else if (s.status === 'WAITING_FOR_APPROVAL' && typeof s.meta.localPrompt === 'string') {
    lines.push(`Pending on the Mac: <i>${e(truncate(s.meta.localPrompt, 300))}</i>${mode === 'present' ? '\n<i>Remote approval needs /away mode.</i>' : ''}`)
  } else if (s.status === 'WAITING_FOR_INPUT' && typeof s.meta.localQuestion === 'string') {
    lines.push(`Question on the Mac: <i>${e(truncate(s.meta.localQuestion, 300))}</i>`)
  }
  if (queuedCount) lines.push(`📨 ${queuedCount} instruction(s) queued for the next delivery point`)
  if (s.errorDetails) lines.push(`⚠️ <i>${e(truncate(s.errorDetails, 300))}</i>`)
  if (s.lastResponse) lines.push(`\n<b>Last response:</b>\n${e(truncate(s.lastResponse, 700))}`)
  if (s.externalUrl) lines.push(`🔗 ${e(s.externalUrl)}`)
  if (s.adapterStatus !== 'connected') lines.push(`Adapter: ${e(s.adapterStatus)}`)
  lines.push(
    `\nRemote: approve ${SUPPORT_ICON[caps.approve]} · answer ${SUPPORT_ICON[caps.answer]} · instruct ${SUPPORT_ICON[caps.prompt]} · stop ${SUPPORT_ICON[caps.stop]}`,
  )
  lines.push(`<code>${e(s.id)}</code>`)
  return lines.join('\n')
}

export function sessionKeyboard(s: Session, caps: AdapterCapabilities, pending: Interaction | null): InlineKeyboard {
  const kb = new InlineKeyboard()
  const active = !TERMINAL_STATUSES.has(s.status) && s.status !== 'DISCONNECTED'
  if (pending && pending.state === 'pending') {
    if (pending.kind === 'permission') {
      if (!pending.localOnly) kb.text('✅ Approve', `i:a:${pending.id}`)
      kb.text('❌ Deny', `i:d:${pending.id}`).row()
    } else {
      kb.text('💬 Reply', `i:r:${pending.id}`).row()
    }
  }
  if (active && caps.prompt !== 'unsupported') kb.text('➕ Send instruction', `s:p:${s.ref}`)
  if (active && caps.stop !== 'unsupported') kb.text('⏹ Stop', `s:x:${s.ref}`)
  kb.row().text('🔄 Refresh', `s:r:${s.ref}`).text('📜 Logs', `s:l:${s.ref}`)
  return kb
}

export interface ProjectCardItem {
  session: Session
  pending: Interaction | null
  caps: AdapterCapabilities
  queued: number
  subagents: (string | null)[]
}

export interface ProjectCardView {
  name: string
  /** The chat shown in detail: picked by the user, or the most recently active one. */
  shown: ProjectCardItem | null
  picked: boolean
  /** The project's other live chats (hidden behind the chat picker). */
  others: ProjectCardItem[]
  /** Show the chat picker instead of the shown chat's buttons. */
  picker: boolean
}

const PENDING_LABEL = { permission: '🔐 Approval needed', question: '❓ Question', idle: '💬 Waiting for you' } as const
const PICKER_MAX = 12

const chatState = ({ session: s, pending }: ProjectCardItem): string => (pending ? `<b>${PENDING_LABEL[pending.kind]}</b>` : STATUS_LABEL[s.status])

/** One message per project topic: the shown chat in detail, other chats only as a count (or a short "needs you" note). */
export function renderProjectCard(v: ProjectCardView, mode: RemoteMode): string {
  const total = (v.shown ? 1 : 0) + v.others.length
  const lines = [`📁 <b>${e(v.name)}</b> · ${total ? `${total} live chat${total === 1 ? '' : 's'}` : 'no live chats'}`]
  const x = v.shown
  if (x) {
    const s = x.session
    lines.push('', `<b>#${s.ref}</b> ${AGENT_LABEL[s.agentType]} · ${chatState(x)}${v.picked ? ' · 📌 picked' : ''}`)
    if (s.currentTask) lines.push(`Task: <i>${e(truncate(s.currentTask, 300))}</i>`)
    lines.push(`Started ${formatTime(s.startedAt)} · ${formatDuration((s.endedAt ?? Date.now()) - s.startedAt)} · last activity ${formatTime(s.lastActivityAt)}`)
    if (x.subagents.length) {
      const names = x.subagents.map((n) => e(n ?? 'subagent'))
      lines.push(`🤖 ${names.length} subagent${names.length === 1 ? '' : 's'} running: ${truncate(names.join(', '), 200)}`)
    }
    if (x.pending) lines.push(`Pending: <b>${e(truncate(x.pending.title, 200))}</b>`)
    else if (s.status === 'WAITING_FOR_APPROVAL' && typeof s.meta.localPrompt === 'string') {
      lines.push(`Pending on the Mac: <i>${e(truncate(s.meta.localPrompt, 300))}</i>${mode === 'present' ? ' (remote approval needs /away)' : ''}`)
    } else if (s.status === 'WAITING_FOR_INPUT' && typeof s.meta.localQuestion === 'string') {
      lines.push(`Question on the Mac: <i>${e(truncate(s.meta.localQuestion, 300))}</i>`)
    }
    if (x.queued) lines.push(`📨 ${x.queued} instruction(s) queued`)
    if (s.errorDetails) lines.push(`⚠️ <i>${e(truncate(s.errorDetails, 300))}</i>`)
    if (s.lastResponse) lines.push(`\n<b>Last response:</b>\n${e(truncate(s.lastResponse, 900))}`)
  }
  const needsYou = v.others.filter((o) => o.pending)
  if (needsYou.length) lines.push('', ...needsYou.map((o) => `⚠️ <b>#${o.session.ref}</b> ${PENDING_LABEL[o.pending!.kind]}`))
  if (v.others.length && !v.picker) lines.push('', `<i>+${v.others.length} other chat${v.others.length === 1 ? '' : 's'} hidden · 💬 Chats to switch</i>`)
  if (v.picker) lines.push('', '<i>Pick a chat to show here (typing in this topic then goes to it):</i>')
  return lines.join('\n')
}

export function projectKeyboard(v: ProjectCardView): InlineKeyboard | undefined {
  const x = v.shown
  if (!x) return undefined
  const ref = x.session.ref
  const kb = new InlineKeyboard()
  if (v.picker) {
    for (const o of [x, ...v.others].sort((a, b) => b.session.lastActivityAt - a.session.lastActivityAt).slice(0, PICKER_MAX)) {
      const s = o.session
      const icon = o.pending ? '⚠️' : STATUS_LABEL[s.status].split(' ')[0]
      kb.text(`${s.ref === ref ? '• ' : ''}${icon} #${s.ref} ${truncate(s.currentTask ?? '', 36)}`, `P:s:${s.ref}`).row()
    }
    if (v.picked) kb.text('↩ Follow latest', `P:f:${ref}`)
    return kb.text('✖ Close', `P:c:${ref}`)
  }
  const p = x.pending
  if (p?.kind === 'permission') {
    if (!p.localOnly) kb.text('✅ Approve', `i:a:${p.id}`)
    kb.text('❌ Deny', `i:d:${p.id}`).row()
  } else if (p) {
    kb.text('💬 Reply', `i:r:${p.id}`).row()
  }
  if (x.caps.prompt !== 'unsupported') kb.text('➕ Instruction', `s:p:${ref}`)
  if (x.caps.stop !== 'unsupported') kb.text('⏹ Stop', `s:x:${ref}`)
  kb.text('📜 Logs', `s:l:${ref}`).row()
  if (v.others.length) kb.text(`💬 Chats (${v.others.length + 1})`, `P:l:${ref}`)
  if (v.picked) kb.text('↩ Follow latest', `P:f:${ref}`)
  kb.text('🔄', `P:r:${ref}`)
  return kb
}

export function renderInteraction(i: Interaction, s: Session): string {
  const head =
    i.kind === 'permission'
      ? `🔐 <b>Approval needed</b> · ${sessionTitle(s)}`
      : i.kind === 'question'
        ? `❓ <b>Copilot asks</b> · ${sessionTitle(s)}`
        : `✅ <b>Turn complete</b> · ${sessionTitle(s)}`
  const lines = [head, `<i>${AGENT_LABEL[s.agentType]} · ${formatTime(i.createdAt)}</i>`]
  if (s.currentTask && i.kind !== 'question') lines.push(`Task: <i>${e(truncate(s.currentTask, 200))}</i>`)
  if (i.kind === 'permission') {
    lines.push(`\n<b>${e(i.title)}</b>`, `<pre>${e(truncate(i.details, 1200))}</pre>`)
    if (i.dangerous) lines.push('⚠️ <b>Potentially dangerous</b> — approval needs a second confirmation.')
    if (i.localOnly) lines.push('🛡 Sandbox bypass: can only be approved on the Mac (you may deny remotely).')
  } else if (i.kind === 'question') {
    lines.push(`\n${e(truncate(i.details, 2500))}`)
    if (i.choices.length) lines.push('', ...i.choices.map((c, n) => `${n + 1}. ${e(truncate(c, 300))}`))
    lines.push('\n🧪 <i>Remote answers use an experimental channel (the question UI is skipped and your answer is passed to the agent).</i>')
  } else {
    lines.push(`\n${e(truncate(i.details, 2500))}`, '\n<i>The session is held open so your next instruction continues this same session.</i>')
  }
  const outcome = renderOutcome(i)
  if (outcome) lines.push(`\n${outcome}`)
  return lines.join('\n')
}

function describeResponse(i: Interaction): string {
  const r = i.response
  if (!r) return ''
  switch (r.type) {
    case 'approve':
      return r.scope === 'session' ? '✅ Approved for this session' : '✅ Approved'
    case 'deny':
      return '❌ Denied'
    case 'answer':
    case 'prompt':
      return `💬 “${e(truncate(r.text, 300))}”`
    case 'local':
      return '💻 Handed back to the Mac'
    case 'stop':
      return '⏹ Stop requested'
  }
}

export function renderOutcome(i: Interaction): string {
  const note = i.deliveryNote ? `\n<i>${e(i.deliveryNote)}</i>` : ''
  switch (i.state) {
    case 'pending':
      return ''
    case 'answered':
      return `${describeResponse(i)} · ⏳ handing over…${note}`
    case 'delivered':
      return `${describeResponse(i)} · 📬 <b>delivered</b>${note}`
    case 'expired':
      return `⌛ Expired${note}`
    case 'cancelled':
      return `🚫 Cancelled${note}`
    case 'failed':
      return `${describeResponse(i)} · ⚠️ <b>not delivered</b>${note}`
  }
}

export function interactionKeyboard(i: Interaction, s: Session, confirmDanger = false, quickReplies: string[] = []): InlineKeyboard | undefined {
  if (i.state !== 'pending') return undefined
  const kb = new InlineKeyboard()
  if (i.kind === 'permission') {
    if (confirmDanger) {
      return kb.text('⚠️ Yes, approve once', `i:c:${i.id}`).row().text('↩️ Cancel', `i:v:${i.id}`)
    }
    if (!i.localOnly) {
      kb.text('✅ Approve', `i:a:${i.id}`)
      if (!i.dangerous && !/^(bash|powershell|shell)$/i.test(i.toolName ?? '')) kb.text('✅ For session', `i:A:${i.id}`)
      kb.row()
      if (!i.dangerous) kb.text('⚡ Allow all', `i:L:${i.id}`).row()
    }
    kb.text('❌ Deny', `i:d:${i.id}`).text('💻 On Mac', `i:m:${i.id}`).row()
    kb.text('⏹ Deny + stop agent', `i:s:${i.id}`)
  } else if (i.kind === 'question') {
    i.choices.forEach((c, n) => kb.text(`${n + 1}. ${truncate(c, 40)}`, `i:o:${i.id}:${n}`).row())
    if (i.allowFreeform || !i.choices.length) kb.text('✍️ Reply with text', `i:r:${i.id}`)
    kb.text('💻 On Mac', `i:m:${i.id}`)
  } else {
    quickReplies.forEach((q, n) => kb.text(`▶️ ${truncate(q, 30)}`, `i:q:${i.id}:${n}`).row())
    kb.text('✍️ Send next instruction', `i:r:${i.id}`).row().text('🏁 Release (finish turn)', `i:m:${i.id}`)
  }
  if (s.status !== 'DISCONNECTED') kb.row().text('📌 Show this chat', `P:s:${s.ref}`)
  return kb
}

export function renderSessionList(sessions: Session[], mode: RemoteMode): string {
  if (!sessions.length) return `No active Copilot sessions.\nMode: <b>${mode}</b>\n\nStart <code>copilot</code> in a terminal or use Agent mode in VS Code; sessions appear automatically via hooks.`
  const lines = [`<b>Sessions</b> (mode: <b>${mode}</b>)`, '']
  for (const s of sessions) {
    lines.push(
      `<b>#${s.ref}</b> ${e(s.repoName ?? '?')} · ${AGENT_LABEL[s.agentType]}\n   ${STATUS_LABEL[s.status]} · ${formatTime(s.lastActivityAt)}${s.currentTask ? `\n   <i>${e(truncate(s.currentTask, 80))}</i>` : ''}`,
    )
  }
  return lines.join('\n')
}

export function renderLogs(s: Session, entries: ActivityEntry[]): string {
  const lines = [`📜 <b>Recent activity</b> · ${sessionTitle(s)}`, '']
  if (!entries.length) lines.push('<i>No activity recorded.</i>')
  for (const a of entries) lines.push(`<code>${formatTime(a.at)}</code> ${e(truncate(a.text, 200))}`)
  return truncate(lines.join('\n'), 3900)
}

export function renderHealth(h: HealthSnapshot): string {
  const age = h.lastHookEventAt ? `${formatDuration(Date.now() - h.lastHookEventAt)} ago` : 'never'
  return [
    `Service uptime: ${formatDuration(h.uptimeSec * 1000)}`,
    `Telegram: ${h.telegram}`,
    `Remote mode: <b>${h.remoteMode}</b> ${h.remoteMode === 'away' ? '(approvals & questions are routed here)' : '(you answer on the Mac; Telegram monitors)'}`,
    `Allow all (away): <b>${h.allowAll ? 'on' : 'off'}</b>${h.allowAll ? ' (only dangerous tool calls ask here)' : ''}`,
    `Active sessions: ${h.activeSessions}`,
    `VS Code windows connected: ${h.vscodeInstances}`,
    `Cloud agent monitoring: ${h.cloud}`,
    `Last hook event: ${age}`,
  ].join('\n')
}

export const HELP_TEXT = `<b>Copilot Remote — commands</b>

<b>Topics:</b> every project gets one topic (see the sidebar). Its card shows the latest active chat (subagents count as part of their chat); 💬 Chats switches to another one. Just type in the topic to talk to the shown chat; reply to a #N message to pick a chat. Commands inside a topic default to that session. 👀 = queued, 👍 = delivered. If the session in a topic has ended, typing there resumes it (or starts a new one) as a headless Copilot CLI session.

/dashboard — live dashboard (pinned)
/sessions — list active sessions
/status [id] — service status, or one session's card
/reply &lt;id&gt; &lt;message&gt; — answer a pending question (or send as next instruction)
/prompt &lt;id&gt; &lt;message&gt; — send additional instructions
/new [project] &lt;message&gt; — start a headless Copilot CLI session in a project (inside a topic: that project)
/stop &lt;id&gt; — stop the agent (asks for confirmation)
/logs &lt;id&gt; — recent activity
/away — route approvals/questions to Telegram
/present — handle prompts on the Mac (Telegram only monitors)
/allowall [on|off] — in away mode, auto-approve tool calls like the chat's "allow all" (dangerous ones still ask)
/cleanup — delete topics of projects with no live sessions
/vscode_chat &lt;id&gt; &lt;message&gt; — 🧪 type into VS Code's active chat panel (may not be the same session)
/help — this help

<b>id</b> is the short number (e.g. <code>12</code>), the full session ID, or a unique prefix.
Reply to any bot message that asks for text to send long answers.

<b>How delivery works</b> (official Copilot hooks only):
• Approvals → <code>permissionRequest</code> hook (needs /away mode)
• Instructions while working → next tool boundary (<code>postToolUse</code>)
• Instructions after a turn → next turn of the same session (<code>agentStop</code> block)
• Idle sessions cannot be woken by any public API: instructions stay queued until the session runs again (or tap 🚀 to run them in a new session)
• Sessions started from Telegram send approvals and turn ends here in any mode
• Stop → interrupts at the next permission check
• Question answers → 🧪 experimental`
