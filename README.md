# Copilot Telegram Remote

<p align="center"><img src="docs/screenshots/icon.png" width="96" alt="Copilot Remote icon"></p>

Monitor and control your **already-running** GitHub Copilot agents on your Mac from a private Telegram bot on your iPhone.

- Copilot **CLI** sessions (`copilot`) and **VS Code Agent mode** sessions: live status, approvals, questions, follow-up instructions, and stop.
- **Copilot cloud agent** tasks: lifecycle monitoring, plus instructions sent as `@copilot` PR comments.

It never creates replacement sessions. Everything goes through official, documented interfaces, and anything experimental is labeled 🧪.

> **macOS only.** The Mac is the hub. It must stay **powered on, awake and online** while you're away. A sleeping or offline Mac means no notifications and no control.

---

**Download:** [latest release](https://github.com/tr3v3r/copilot-telegram-remote/releases/latest): `Copilot-Remote-<version>.dmg`, universal (Apple silicon + Intel). Drag the app to Applications, allow it once in **System Settings → Privacy & Security → Open Anyway**, then paste your bot token.

## Screenshots

| Dashboard (light) | Dashboard (dark) |
|---|---|
| <img src="docs/screenshots/dashboard-light.png" width="360" alt="Dashboard widget, light theme"> | <img src="docs/screenshots/dashboard-dark.png" width="360" alt="Dashboard widget, dark theme"> |

The pinned dashboard widget, rendered from the real widget code with demo sessions. It shows Present/Away mode, session status, one-tap approve/deny and links to each session's project topic. Telegram screenshots of the topic sidebar and approvals are coming.

## Capability matrix

Research basis: [Copilot hooks reference](https://docs.github.com/en/copilot/reference/hooks-reference), [VS Code agent hooks](https://code.visualstudio.com/docs/copilot/customization/hooks), [Copilot SDK](https://github.com/github/copilot-sdk), [Agent Tasks REST API](https://docs.github.com/en/rest/agent-tasks/agent-tasks), and [steering cloud agents with @copilot](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/coding-agent/make-changes-to-an-existing-pr).

| Capability | Copilot CLI | VS Code Agent mode | Cloud agent |
|---|---|---|---|
| Session discovery and lifecycle | ✅ hooks (`sessionStart`/`sessionEnd`/…) | ✅ same hooks: VS Code shares the Copilot harness and `~/.copilot/hooks` | ✅ Agent Tasks API (public preview), polled |
| Current prompt / last response | ✅ `userPromptSubmitted`, transcript on `agentStop` | ✅ same | ✅ task prompt; no response text |
| Approve / deny tool permissions | ✅ `permissionRequest` → `allow`/`deny` (in **away** mode) | ✅ same harness¹ | 🚫 cloud tools are pre-approved |
| Stop the agent | ✅ at the next permission check (`deny` + `interrupt: true`) | ✅ same¹ | 🚫 no public API |
| Extra instructions while working | ✅ `postToolUse` → `additionalContext` (next tool boundary) | ✅ same¹ | ✅ `@copilot` PR comment (when a PR exists) |
| Instruction after a turn, same session | ✅ `agentStop` → `decision: block` + `reason` (needs **away** mode hold) | ✅ same¹ | ✅ `@copilot` PR comment |
| Wake a session that is **idle** at its prompt | 🚫 no public API: queued until the session runs again | 🚫 same (🧪 `/vscode_chat` can type into the *active* chat panel, which may not be the same session) | n/a |
| Answer `ask_user` questions | 🧪 deny `ask_user` and pass your answer as the reason | 🧪 same | 🚫 |
| Attach SDK to a running interactive session | 🚫 the SDK can only create or resume sessions in its own runtime; not used | 🚫 | 🚫 |
| Disconnect / stop detection | ✅ host PID liveness + session transcript (`abort`, `session.shutdown`, turn end) | ✅ runtime PID + extension heartbeat + session transcript | ✅ task state |

¹ VS Code runs the same Copilot runtime and hook format as the CLI (VS Code docs: "VS Code, the GitHub Copilot app, and GitHub Copilot CLI share this harness and its hook format"). Verified end to end with the CLI. Verify on your own VS Code version: VS Code agent hooks are in preview.

**Things this app deliberately does *not* do:**
- No undocumented VS Code or Copilot internals. VS Code has no public API to read or drive another extension's chat session.
- No replacement sessions. `CopilotClient.resumeSession()` would start a second runtime on the same session files, which risks corrupting a session that is still open.
- No webhook-based "injection" into cloud sessions. Steering uses `@copilot` PR comments only.
- No auto-approval. Commands that match dangerous patterns (`rm -rf`, `sudo`, `git push --force`, `curl | sh`, …) need a second confirmation tap. Shell commands can never be "approved for session".

---

## How it works

```mermaid
flowchart LR
  subgraph Mac
    CLI[copilot CLI] -- hooks --> H[hook.js]
    VSC[VS Code Copilot runtime] -- hooks --> H
    EXT[VS Code extension] -- heartbeat/long-poll --> S
    H -- HTTP 127.0.0.1 + shared secret --> S[server<br/>launchd agent]
    S --- DB[(SQLite)]
  end
  S -- long polling, outbound only --> TG[Telegram Bot API]
  S -- REST polling --> GH[GitHub Agent Tasks API]
  TG --- Phone[iPhone]
```

- `~/.copilot/hooks/copilot-telegram-remote.json` registers a tiny Node script (`hook.js`) for each Copilot hook event. Copilot CLI and VS Code both load this file.
- `hook.js` forwards the event to the local server. For approvals and questions, the server **holds the request open** until you answer in Telegram, then returns the documented hook output. The hook then acknowledges, so "📬 delivered" means the decision really reached the session.
- **Fail-safe:** if the server is down, misconfigured or slow, the hook prints `{}` and Copilot behaves normally. Hook timeouts are fail-open. A crashing `preToolUse` would deny, so the hook never exits non-zero.
- Telegram uses **long polling**, so no inbound port, webhook or tunnel is needed. The HTTP server listens on `127.0.0.1` only.

### Present vs away mode
| | present (default) | away |
|---|---|---|
| Permission prompts | shown on the Mac as usual; Telegram notifies | sent to Telegram (falls back to the Mac after `APPROVAL_TIMEOUT_SEC`) |
| `ask_user` questions | answered on the Mac | sent to Telegram 🧪 |
| End of a turn | session goes idle | turn is **held** for `IDLE_HOLD_SEC` so your next Telegram instruction continues the same session |

Switch with `/away` and `/present` in Telegram, the VS Code status bar, or automatically after VS Code has been unfocused for N minutes (`copilotTelegramRemote.autoAwayAfterMinutes`). The menu bar app also switches to Away when you lock the screen and back to Present when you unlock it (Remote mode tab → *Away when the screen is locked*; unlocking never overrides a mode you set yourself).

**Typical flow:** start Copilot on the Mac → `/away` → leave → approve, answer and send instructions from your iPhone → `/present` when you're back.

---

## Install

### Option A: macOS app (recommended)

`Copilot Remote.app` is a menu bar app that bundles its own Node.js runtime, so you don't need Node, npm or a terminal.

1. Build it once (needs Xcode command line tools and Node.js for the build only):
   ```bash
   ./scripts/build-macos-app.sh              # native architecture
   ./scripts/build-macos-app.sh --universal  # Apple silicon + Intel
   ```
   This produces `dist/Copilot Remote.app` and `dist/Copilot-Remote-<version>.dmg`.
2. Open the DMG, drag **Copilot Remote** to **Applications**, and open it.
3. Paste your bot token, then press **Start** in the bot chat. The app detects your Telegram user ID and does everything else: config file, Copilot hooks, launchd agent, VS Code extension, and a login item for the menu bar icon.

The menu bar icon shows the service status and active sessions. Use it to switch **Present/Away**, send a test notification, start/stop/restart the service, keep the Mac awake, open logs, or uninstall. The background service is the same launchd agent (`com.copilot-telegram-remote`) and keeps running after you quit the menu bar app.

If an earlier `install.sh` installation exists, the app reuses its config and history and repoints the hooks and launchd agent to the runtime inside the app. If you move or update the app, open it once so it repoints them again.

**Redeploy after pulling changes** (or on a fresh Mac):
```bash
git clone <your-repo-url> copilot-telegram-remote && cd copilot-telegram-remote   # first time only
./scripts/deploy-macos-app.sh        # or: npm run app:deploy
```
This builds the app, replaces `/Applications/Copilot Remote.app`, launches it, and waits until the background service runs the new build. Settings, bot token and history in `~/Library/Application Support/copilot-telegram-remote` are kept. On a Mac without a config, the setup window opens instead. Build requirements: Xcode command line tools (`xcode-select --install`), Node.js ≥ 22.13 and internet access (the bundled Node.js runtime is downloaded from nodejs.org and checksum-verified).

**First launch of a downloaded copy.** The app is ad-hoc signed, not notarized, so macOS blocks it the first time. Open it once, dismiss the warning, then go to **System Settings → Privacy & Security** and click **Open Anyway**. Right-click → Open no longer bypasses Gatekeeper on recent macOS. Alternatively run `xattr -dr com.apple.quarantine "/Applications/Copilot Remote.app"`. After that, the app unblocks its bundled runtime by itself.

### Option B: script install

Requirements: macOS, Node.js **≥ 22.13** (uses built-in `node:sqlite`, so no native builds), a Telegram account. Optional: Copilot CLI, VS Code.

```bash
cd ~/Desktop/copilot-telegram-remote
./scripts/install.sh
```

The installer:
1. Checks Node, builds the project.
2. Runs **interactive setup** on first run: validates your bot token, detects your Telegram user ID when you press *Start* in the bot, generates the shared secret, and optionally sets a GitHub token. It writes `~/Library/Application Support/copilot-telegram-remote/.env` with mode `600`.
3. Deploys the app to `~/Library/Application Support/copilot-telegram-remote/app`. launchd agents can't read TCC-protected folders like `~/Desktop`, so it doesn't run from there.
4. Installs Copilot hooks to `~/.copilot/hooks/copilot-telegram-remote.json`.
5. Installs and starts the launchd agent `com.copilot-telegram-remote` (runs at login, restarts on crash).
6. Packages and installs the VS Code extension (`--no-vscode` to skip).

Then:
- Restart running `copilot` sessions and reload VS Code windows so they load the hooks.
- In Telegram: `/start`.
- `npm run doctor` checks everything. `npm run test-notify` sends a test message.

Re-run `./scripts/install.sh` after pulling changes. Uninstall with `./scripts/uninstall.sh`, which asks before deleting config and data.

### Creating the bot
1. In Telegram, open **@BotFather** → `/newbot` → pick a name → copy the token.
2. Optional, recommended: `/setjoingroups` → *Disable*. The bot only answers allow-listed users in private chats.

### Cloud agent (optional)
Create a fine-grained PAT with **Agent tasks: read**. To send `@copilot` instructions, also add **Pull requests: write** and **Issues: write**. Enter it during setup, or set `GITHUB_TOKEN` in the `.env` file and restart the service.

---

## Telegram usage

### Topics: one per project
On startup the service switches the bot to **topic mode** with a topic sidebar (Bot API `setMySettings`). Sessions are grouped by project: each repository gets one topic, e.g. `my-repo`, no matter how many CLI / VS Code / Cloud sessions run in it. Set `TELEGRAM_TOPICS=off` to keep a single chat.

- A **chat** is one Copilot conversation. **Subagents** it starts (e.g. `task`/explore agents) are part of that chat, not separate sessions: their tool steps appear in its activity, approvals and questions are raised on it, and the card shows how many are running.
- Each project topic has **one project card** showing the **latest active chat** in detail (status, task, pending request, last response) with its buttons (✅/❌ or 💬 Reply, ➕ instruction, ⏹ stop, 📜 logs). Other chats are hidden; **💬 Chats** opens a picker to show another one (📌 picked) and **↩ Follow latest** switches back. Chats waiting for you are flagged on the card even when hidden.
- **Just type in the project topic** to talk to the chat shown on the card. **Reply to a `#N` message** to target that chat instead. Text answers a pending question, continues a held turn, or is queued as an instruction.
- Your message gets a reaction instead of a reply: 👀 queued → 👍 delivered (hook confirmed), 🤷 not delivered (with an explanation).
- Commands inside a topic default to the shown chat, e.g. `/stop`, `/logs`, `/status`. Give an id (`/stop 12`) to pick another chat of the project.
- Approvals, questions and "turn complete" messages arrive in the project topic **with sound**. The project card, progress, completion and delivery notices are **silent**.
- While a session works, its topic shows a live "working…" preview of the latest steps (Bot API `sendMessageDraft`; set `PROGRESS_NOTIFICATIONS=edit` for card edits instead).
- `/cleanup` (or 🧹 on the dashboard) deletes topics of projects with no live sessions. Per-session topics from older versions are deleted automatically on upgrade.

### Dashboard
`/start`, `/dashboard` or the **📊 Dashboard** keyboard button posts a pinned live dashboard. It's a Telegram **widget**: an interactive panel inside the message that updates in place. It shows:
- Present/Away switch
- one row per project: the chat that needs you (else the shown/latest one) and how many other chats it has
- ✅/❌ buttons for pending approvals (dangerous and sandbox-bypass requests need the topic's two-step confirmation)
- tap a session to jump to its project topic

If widgets aren't available, a pinned text dashboard is used instead (`TELEGRAM_DASHBOARD=widget|text|off`).

The persistent keyboard has **📊 Dashboard · 🏃 Away · 💻 Present**. Held turns and "turn complete" messages offer **quick replies** (`QUICK_REPLIES`, default: *Continue*, *Run the tests and fix any failures*, *Summarize what you changed*).

### Commands
| Command | |
|---|---|
| `/start` | welcome, connection status, keyboard, dashboard |
| `/dashboard` | (re)post the pinned dashboard |
| `/sessions` | active sessions with links to their project topics |
| `/status [id]` | service health, or one session card |
| `/reply [id] <message>` | answers a pending question / held turn; otherwise sent as an instruction |
| `/prompt [id] <message>` | additional instructions |
| `/stop [id]` | stop (with confirmation) |
| `/logs [id]` | recent activity |
| `/away`, `/present` | remote mode |
| `/cleanup` | delete topics of projects with no live sessions |
| `/vscode_chat <id> <message>` | 🧪 type into VS Code's active chat panel (requires `copilotTelegramRemote.allowChatSubmit`) |
| `/help` | help |

`id` is the short number shown as `#12`, the full session ID, or a unique prefix. It's optional inside a project topic (defaults to the session described above). Buttons that need text (**Reply**, **Send instruction**) use Telegram *ForceReply*. In a topic you can also just type.

**Session cards** are edited in place as status changes. Every answer shows its real delivery state: ⏳ handing over → 📬 delivered (hook confirmed) / ⚠️ not delivered / ⌛ expired.

---

## Configuration

All settings live in `~/Library/Application Support/copilot-telegram-remote/.env`. See [.env.example](.env.example) for every option. Restart after changes:

```bash
launchctl kickstart -k gui/$(id -u)/com.copilot-telegram-remote
```

If you change `APPROVAL_TIMEOUT_SEC`, `QUESTION_TIMEOUT_SEC` or `IDLE_HOLD_SEC`, also re-run `./scripts/install.sh` (it re-generates hook timeouts).

Key options: `REMOTE_MODE_DEFAULT`, `AWAY_ALLOW_ALL`, `IDLE_HOLD_SEC`, `PROGRESS_NOTIFICATIONS` (`draft|edit|message|off`), `TELEGRAM_TOPICS` (`auto|off`), `TELEGRAM_DASHBOARD` (`widget|text|off`), `QUICK_REPLIES`, `PERMISSION_PASSTHROUGH_TOOLS`, `DANGEROUS_COMMAND_PATTERNS`, `KEEP_AWAKE`.

## Security

- Telegram: numeric user-ID allowlist, private chats only, per-user rate limiting. Updates from anyone else are dropped and logged.
- Local API: binds to `127.0.0.1` (startup refuses non-loopback unless explicitly overridden), uses a shared-secret bearer token compared in constant time, a Host-header check (DNS-rebinding guard), zod-validated input, 1 MB body limit and rate limiting.
- Secrets live only in the `600` env file. Bot token, shared secret and GitHub token are scrubbed from logs.
- No shell is ever built from user input. Hook execution uses `exec` + args, not a shell.
- Never auto-approves unless you turn on **allow all** (`/allowall` or `AWAY_ALLOW_ALL=true`). Even then, dangerous commands need a second tap, and sandbox-bypass requests can only be approved on the Mac.
- Note: approval messages contain the commands and file paths the agent wants to use. They go only to your private bot chat.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| No messages at all | `npm run doctor`. Open the bot and press **Start** (bots can't message you first). Check that `TELEGRAM_ALLOWED_USER_IDS` is your numeric ID. |
| Sessions don't appear | Restart the Copilot session after installing hooks. Check that `~/.copilot/hooks/copilot-telegram-remote.json` exists. In VS Code, select the **Copilot** session target, and check *Hooks* in the Agent Customizations editor. Managed/enterprise settings (`allowManagedHooksOnly`) can block user hooks. |
| Approvals not arriving in Telegram | You're in **present** mode, so send `/away`. Tools listed in `PERMISSION_PASSTHROUGH_TOOLS` are never routed. |
| Away mode asks for every tool even though the chat is set to "allow all" | Copilot runs the hook *before* its own allow-all check, and the hook can't see that setting. Send `/allowall on` (or set `AWAY_ALLOW_ALL=true`) to auto-approve in away mode. |
| "Queued … session is idle" | Expected: no public API can wake an idle session. Use `/away` *before* the turn ends so it is held for your instruction. |
| "Not delivered: the agent is no longer waiting" | You answered on the Mac, the hold timed out, or the turn was interrupted. |
| Session shows 🔌 disconnected | The terminal or VS Code that hosted it was closed. |
| Session stuck on *Working* after you pressed Stop or closed the chat | Copilot fires no hook for a user stop. The service reads `~/.copilot/session-state/<id>/events.jsonl` every 20 s and marks the session stopped, closed, or waiting about 30 s after the last activity. |
| Sandbox enabled in Copilot CLI | Sandboxed hooks may be denied network access to `127.0.0.1`. Allow localhost or disable the session sandbox. |
| Service not running | `launchctl print gui/$(id -u)/com.copilot-telegram-remote`; logs: `tail -f ~/Library/Application\ Support/copilot-telegram-remote/logs/service*.log`. Exit code 78 = invalid config: run `npm run setup`. |
| `getUpdates` conflict during setup | The service is already polling. Stop it: `launchctl bootout gui/$(id -u)/com.copilot-telegram-remote`. |
| Mac went to sleep | Keep it on power, set `KEEP_AWAKE=true` (uses `caffeinate -i`), or disable sleep in System Settings. A closed lid still sleeps unless an external display and power are connected. |
| No topics / dashboard shows "unsupported message" | Update the Telegram app (topics in bot chats and widgets are 2026 features). Logs show `could not enable topic mode` or `dashboard widget unavailable` when the Bot API refused; the service then falls back to a single chat / text dashboard. |
| Remote follow-ups stop after many in a row | Copilot ends a turn after 8 consecutive `agentStop` blocks (runaway guard). Send the next instruction from the Mac or wait for a new turn. |

## Project layout

```
apps/server            entry (main.ts), local HTTP API, controller, CLI (setup/doctor/test-notify/install-hooks)
apps/vscode-extension  presence, liveness, status bar, 🧪 chat submit
apps/macos             SwiftUI menu bar app: setup wizard, service control (built by scripts/build-macos-app.sh)
packages/core          types, config (zod), logger (pino, secret scrubbing), protocol, utilities
packages/session-registry  SQLite (node:sqlite) sessions, interactions, prompts, activity
packages/telegram      grammY bot: commands, cards, inline keyboards, ForceReply, notifications
packages/adapters/cli  hook bridge (hook.js), hook handler, hook installer, transcript reader (CLI + VS Code)
packages/adapters/vscode  server side of the extension channel
packages/adapters/cloud   Agent Tasks API poller, @copilot PR comments
config/                launchd plist template
scripts/               install.sh, uninstall.sh, package-extension.sh, build-macos-app.sh, deploy-macos-app.sh
```

Development: `npm run build`, then `CTR_HOME=/tmp/ctr-dev node apps/server/dist/main.js` with a separate `.env` in `/tmp/ctr-dev`.

## License

[MIT](LICENSE)
