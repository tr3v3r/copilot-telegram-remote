import { InlineKeyboard } from 'grammy'
import { escapeHtml as e, formatTime, truncate, type Interaction, type RemoteMode, type Session, type SessionStatus } from '@ctr/core'
import { STATUS_LABEL } from './render.js'

/** One row (a project's shown chat) in the widget's chat state: [ref, repo, agent, status, pending, threadId, check, flags, other chats]. */
export type DashboardRow = [number, string, 'c' | 'v' | 'k', string, '' | 'p' | 'q' | 'i', number, string, number, number]

export interface DashboardState {
  v: 1
  /** remote mode: a = away, p = present */
  mo: 'a' | 'p'
  /** updated at (unix seconds) */
  t: number
  /** last action result shown in the footer */
  m?: string
  /** sessions that didn't fit */
  n: number
  /** ended session topics that /cleanup would remove */
  e: number
  s: DashboardRow[]
}

export interface DashboardSession {
  session: Session
  pending: Interaction | null
  threadId: number | null
  /** other live chats of the same project (hidden behind this row) */
  others?: number
}

const STATUS_CODE: Record<SessionStatus, string> = {
  STARTING: 'S',
  WORKING: 'W',
  WAITING_FOR_INPUT: 'I',
  WAITING_FOR_APPROVAL: 'A',
  COMPLETED: 'C',
  FAILED: 'F',
  STOPPED: 'X',
  DISCONNECTED: 'D',
}
const AGENT_CODE = { cli: 'c', vscode: 'v', cloud: 'k' } as const
const PENDING_CODE = { permission: 'p', question: 'q', idle: 'i' } as const
/** Widget chat state is limited to 1024 bytes; keep headroom. */
const MAX_STATE_BYTES = 1000

/** Short prefix of the pending interaction ID, so a tap on a stale row can't approve a newer request. */
export const interactionCheck = (i: Interaction): string => i.id.replace(/-/g, '').slice(0, 6)

export function buildDashboardState(items: DashboardSession[], mode: RemoteMode, endedTopics: number, message?: string): DashboardState {
  // Stable order (needs-you first, then newest) so progress ticks don't reorder rows and trigger edits.
  const needsYou = (x: DashboardSession) => Number(x.pending?.state === 'pending')
  const sorted = [...items].sort((a, b) => needsYou(b) - needsYou(a) || b.session.ref - a.session.ref)
  const state: DashboardState = { v: 1, mo: mode === 'away' ? 'a' : 'p', t: Math.floor(Date.now() / 1000), n: 0, e: endedTopics, s: [] }
  if (message) state.m = truncate(message, 90)
  for (const [idx, { session: s, pending, threadId, others }] of sorted.entries()) {
    const live = pending?.state === 'pending' ? pending : null
    const row: DashboardRow = [
      s.ref,
      truncate(s.repoName ?? 'unknown', 24),
      AGENT_CODE[s.agentType],
      STATUS_CODE[s.status],
      live ? PENDING_CODE[live.kind] : '',
      threadId ?? 0,
      live ? interactionCheck(live) : '',
      live && (live.dangerous || live.localOnly) ? 1 : 0,
      others ?? 0,
    ]
    state.s.push(row)
    if (Buffer.byteLength(JSON.stringify(state)) > MAX_STATE_BYTES) {
      state.s.pop()
      state.n = sorted.length - idx
      break
    }
  }
  return state
}

/**
 * The dashboard widget (Bot API widgets: sandboxed HTML in a message, no network).
 * It renders TelegramWidget.chatData and talks to the bot only through 64-byte requests:
 * r = refresh, m:a / m:p = mode, a:<ref>:<check> / d:<ref>:<check> = approve / deny, c = clean up ended topics.
 */
export function dashboardWidgetHtml(botUsername: string): string {
  return `<style>
body{margin:0;padding:8px 12px 4px;font:14px/1.35 system-ui}
.h{display:flex;align-items:center;gap:8px;margin-bottom:4px}
.h b{flex:1;font-size:15px}
.sg{display:flex;gap:4px}
.sg button{padding:4px 9px;font-size:13px;border-radius:9px;border:0;background:var(--tg-theme-secondary-bg-color);color:var(--tg-theme-text-color)}
.sg button.on{background:var(--tg-theme-button-color);color:var(--tg-theme-button-text-color)}
.r{display:flex;align-items:center;gap:8px;padding:7px 0;border-top:1px solid var(--tg-theme-section-separator-color)}
.i{width:22px;text-align:center}
.n{flex:1;min-width:0}
.n div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
small,.f,.e{color:var(--tg-theme-hint-color);font-size:12px}
.a{display:flex;gap:4px}
.a button{padding:4px 9px;font-size:13px;border-radius:9px}
.f{display:flex;justify-content:space-between;align-items:center;gap:6px;margin-top:4px}
.f button{font-size:12px;padding:2px 9px;border-radius:9px}
.e{padding:8px 0}
</style>
<div id="app"></div>
<script>
var W=window.TelegramWidget,B=${JSON.stringify(botUsername)},st=null,msg="";
var I={S:"🟡",W:"⚙️",I:"💬",A:"🔐",C:"✅",F:"❌",X:"⏹",D:"🔌"},L={S:"Starting",W:"Working",I:"Idle",A:"Approval on Mac",C:"Completed",F:"Failed",X:"Stopped",D:"Disconnected"},G={c:"CLI",v:"VS Code",k:"Cloud"},P={p:"🔐 Approval needed",q:"❓ Question",i:"💬 Waiting for you"};
function esc(s){return String(s).replace(/[&<>"]/g,function(c){return"&#"+c.charCodeAt(0)+";"})}
function load(){try{st=JSON.parse(W.chatData)}catch(x){st=null}}
function ask(d){W.request(d).catch(function(x){msg=x.code==="RATE_LIMITED"?"Slow down…":"⚠️ "+x.code;draw()})}
function draw(){
var s=st||{s:[],mo:"p",t:0,n:0,e:0},h='<div class="h"><b>Copilot</b><div class="sg"><button data-q="m:p" class="'+(s.mo==="p"?"on":"")+'">💻 Present</button><button data-q="m:a" class="'+(s.mo==="a"?"on":"")+'">🏃 Away</button></div></div>';
if(!s.s.length)h+='<div class="e">No active sessions</div>';
s.s.forEach(function(r){
var th=r[5],pd=r[4];
h+='<div class="r"><div class="i">'+(I[r[3]]||"•")+'</div><div class="n"'+(th?' data-l="'+th+'"':"")+'><div><b>#'+r[0]+"</b> "+esc(r[1])+"</div><small>"+G[r[2]]+" · "+(pd?P[pd]:L[r[3]])+(r[8]?" · +"+r[8]+" chat"+(r[8]>1?"s":""):"")+"</small></div>";
if(pd==="p"&&!r[7])h+='<div class="a"><button data-q="a:'+r[0]+":"+r[6]+'">✅</button><button data-q="d:'+r[0]+":"+r[6]+'">❌</button></div>';
else if(pd&&th)h+='<div class="a"><button data-l="'+th+'">Open</button></div>';
h+="</div>"});
if(s.n)h+='<div class="e">+'+s.n+" more · /sessions</div>";
var t=s.t?new Date(s.t*1000).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}):"";
h+='<div class="f"><span>'+esc(msg||s.m||(t?"Updated "+t:""))+"</span><span>"+(s.e?'<button data-q="c">🧹 '+s.e+"</button> ":"")+'<button data-q="r">↻</button></span></div>';
document.getElementById("app").innerHTML=h}
document.addEventListener("click",function(ev){
var el=ev.target;while(el&&!(el.dataset&&(el.dataset.q||el.dataset.l)))el=el.parentNode;
if(!el)return;
if(el.dataset.l){W.openTelegramLink("https://t.me/"+B+"/"+el.dataset.l);return}
ask(el.dataset.q);W.HapticFeedback.selectionChanged();msg="…";draw()});
load();draw();
W.onEvent("chatDataChanged",function(){load();msg="";draw()});
W.onEvent("activated",function(){ask("r")});
ask("r");W.ready();
</script>`
}

/** Text fallback when widgets are disabled or not available. */
export function renderTextDashboard(items: DashboardSession[], mode: RemoteMode): string {
  const lines = [`📊 <b>Copilot dashboard</b> · ${mode === 'away' ? '🏃 Away' : '💻 Present'} · ${formatTime(Date.now())}`]
  if (!items.length) lines.push('', '<i>No active sessions.</i>')
  for (const { session: s, pending, others } of items.slice(0, 15)) {
    const live = pending?.state === 'pending' ? pending : null
    const need = live ? { permission: '🔐 approval needed', question: '❓ question', idle: '💬 waiting for you' }[live.kind] : STATUS_LABEL[s.status]
    lines.push(`<b>#${s.ref}</b> ${e(truncate(s.repoName ?? '?', 30))} · ${need}${others ? ` · +${others} chat${others === 1 ? '' : 's'}` : ''}`)
  }
  return lines.join('\n')
}

export function textDashboardKeyboard(items: DashboardSession[], mode: RemoteMode, botUsername: string): InlineKeyboard {
  const kb = new InlineKeyboard()
  items.slice(0, 8).forEach(({ session: s, threadId }, n) => {
    const label = `#${s.ref} ${truncate(s.repoName ?? '?', 16)}`
    if (threadId) kb.url(label, `https://t.me/${botUsername}/${threadId}`)
    else kb.text(label, `s:r:${s.ref}`)
    if (n % 2 === 1) kb.row()
  })
  return kb
    .row()
    .text(mode === 'away' ? '💻 Present' : '🏃 Away', mode === 'away' ? 'm:p' : 'm:a')
    .text('↻ Refresh', 'D:r')
}
