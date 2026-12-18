# Copilot Telegram Remote

<p align="center"><img src="docs/screenshots/icon.png" width="96" alt="Copilot Remote icon"></p>

Monitor and control the GitHub Copilot agents running on your Mac from a private Telegram bot on your phone. macOS only.

| Menu bar: remote mode | Menu bar: sessions | Telegram dashboard |
|---|---|---|
| <img src="docs/screenshots/menubar-remote-mode.png" width="260" alt="Menu bar app, remote mode tab"> | <img src="docs/screenshots/menubar-sessions.png" width="260" alt="Menu bar app, sessions tab"> | <img src="docs/screenshots/dashboard-light.png" width="260" alt="Telegram dashboard widget"> |

## Why

- Copilot stops to ask for approval or an answer, and the work stalls until you're back at the Mac. With this app, those prompts come to your phone instead.
- Approve or deny tool calls, answer questions, send follow-up instructions, or stop a session, all from Telegram.
- Start new sessions from Telegram: type in a project topic whose session has ended (it's resumed), or use `/new`. They run as headless Copilot CLI sessions on the Mac.
- Each project gets its own Telegram topic, with live status, progress and the agent's last response.
- **Away** mode routes prompts to Telegram; **Present** mode only notifies. It switches to Away automatically when you lock the screen.
- Works with sessions that are already running: Copilot **CLI**, **VS Code** agent mode and the Copilot **cloud agent**.

## Who is it for

- Developers who start long agent tasks and step away from the Mac: meetings, lunch, the commute.
- Anyone running several Copilot sessions at once who wants one place to see which one needs them.
- Teams using the Copilot cloud agent who want task updates on their phone.

## Install

Download the latest release: **[Copilot Remote releases](https://github.com/tr3v3r/copilot-telegram-remote/releases/latest)**.

1. **Install the DMG.** Open `Copilot-Remote-<version>-universal.dmg` and drag **Copilot Remote** to **Applications**. On first launch macOS blocks the app because it isn't notarized: go to **System Settings → Privacy & Security** and click **Open Anyway**.
2. **Create a bot.** In Telegram, open **@BotFather**, send `/newbot`, choose a name and copy the token.
3. **Paste the token into the app**, then press **Start** in your bot's chat. The app sets up everything else.

The Mac must stay on, awake and online while you're away.

## Commands

| Command | |
|---|---|
| `/start` | welcome, connection status, keyboard, dashboard |
| `/dashboard` | (re)post the pinned dashboard |
| `/sessions` | active sessions with links to their project topics |
| `/status [id]` | service health, or one session card |
| `/reply [id] <message>` | answer a pending question or held turn; otherwise sent as an instruction |
| `/prompt [id] <message>` | send additional instructions |
| `/new [project] <message>` | start a headless Copilot CLI session in a project (inside a topic: that project) |
| `/stop [id]` | stop a session (asks for confirmation) |
| `/logs [id]` | recent activity |
| `/away`, `/present` | switch remote mode |
| `/allowall on\|off` | in away mode, auto-approve non-dangerous tool calls |
| `/cleanup` | delete topics of projects with no live sessions |
| `/help` | help |

`id` is the session number shown as `#12`. Inside a project topic it's optional, and you can just type to reply.

Typing in a topic whose session has ended resumes it with `copilot --resume` (or starts a new session if it can't be resumed, e.g. a VS Code chat). If the session is idle at the Mac prompt, the message is queued and a 🚀 button offers to run it in a new session instead. Sessions started from Telegram always send approvals and turn ends to Telegram, even in Present mode. Projects are limited to folders where Copilot has already run. Set `REMOTE_LAUNCH=false` in the service `.env` to turn this off, or `COPILOT_BIN` if `copilot` isn't found.
