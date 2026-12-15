#!/bin/bash
# One-command installer for copilot-telegram-remote (macOS only).
#   ./scripts/install.sh            build, configure (first run), deploy, install hooks + launchd + VS Code extension
#   ./scripts/install.sh --no-vscode   skip the VS Code extension
set -euo pipefail

bold() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
die() { printf '  \033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }

[[ "$(uname -s)" == "Darwin" ]] || die "macOS only."

SRC="$(cd "$(dirname "$0")/.." && pwd)"
export CTR_HOME="${CTR_HOME:-$HOME/Library/Application Support/copilot-telegram-remote}"
APP="$CTR_HOME/app"
LABEL="com.copilot-telegram-remote"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
INSTALL_VSCODE=1
[[ "${1:-}" == "--no-vscode" ]] && INSTALL_VSCODE=0

bold "1/7 Checking prerequisites"
NODE="$(command -v node || true)"
[[ -n "$NODE" ]] || die "Node.js not found. Install Node.js LTS (>= 22.13), e.g. brew install node@22"
NODE="$(cd "$(dirname "$NODE")" && pwd -P)/$(basename "$NODE")"
"$NODE" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' \
  || die "Node.js $("$NODE" -v) is too old; need >= 22.13 (built-in SQLite)."
ok "Node.js $("$NODE" -v) at $NODE"
command -v copilot >/dev/null && ok "Copilot CLI: $(copilot --version 2>/dev/null | head -1)" || printf '  ! Copilot CLI not in PATH (VS Code integration still works)\n'

bold "2/7 Building"
cd "$SRC"
npm install --no-audit --no-fund --loglevel=error
npm run build --silent
ok "Build complete"

bold "3/7 Configuration"
mkdir -p "$CTR_HOME/logs" "$CTR_HOME/data"
chmod 700 "$CTR_HOME"
if [[ ! -f "$CTR_HOME/.env" ]]; then
  [[ -t 0 ]] || die "No configuration yet. Run this installer in an interactive terminal (or run: npm run setup)."
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  "$NODE" apps/server/dist/cli.js setup
fi
[[ -f "$CTR_HOME/.env" ]] || die "Setup did not complete."
chmod 600 "$CTR_HOME/.env"
ok "Config: $CTR_HOME/.env"

bold "4/7 Deploying to $APP"
# Deployed outside ~/Desktop: launchd agents cannot read TCC-protected folders (Desktop/Documents) without extra permissions.
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
mkdir -p "$APP"
rsync -a --delete \
  --exclude '.git' --exclude '.env' --exclude 'dist/*.vsix' --exclude '*.tsbuildinfo' \
  --exclude 'node_modules/.cache' \
  "$SRC/" "$APP/"
ok "Deployed"

bold "5/7 Installing Copilot hooks (CLI + VS Code)"
"$NODE" "$APP/apps/server/dist/cli.js" install-hooks --node "$NODE" --hook "$APP/packages/adapters/cli/dist/hook.js"

bold "6/7 Installing launchd agent"
mkdir -p "$HOME/Library/LaunchAgents"
SVC_PATH="$(dirname "$NODE"):/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
sed -e "s|__NODE__|$NODE|g" -e "s|__APP__|$APP|g" -e "s|__CTR_HOME__|$CTR_HOME|g" -e "s|__PATH__|$SVC_PATH|g" \
  "$SRC/config/$LABEL.plist.template" > "$PLIST"
plutil -lint "$PLIST" >/dev/null || die "Generated plist is invalid: $PLIST"
launchctl bootstrap "$DOMAIN" "$PLIST"
launchctl enable "$DOMAIN/$LABEL"
launchctl kickstart -k "$DOMAIN/$LABEL"
PORT="$(grep -E '^CTR_PORT=' "$CTR_HOME/.env" | cut -d= -f2 || true)"
PORT="${PORT:-7391}"
for _ in $(seq 1 20); do
  curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break
  sleep 0.5
done
curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && ok "Service running on 127.0.0.1:$PORT" \
  || die "Service did not start. See $CTR_HOME/logs/service.err.log"

bold "7/7 VS Code extension"
CODE_BIN="$(command -v code || true)"
[[ -z "$CODE_BIN" && -x "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" ]] && CODE_BIN="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
if [[ "$INSTALL_VSCODE" == 1 && -n "$CODE_BIN" ]]; then
  VSIX="$("$SRC/scripts/package-extension.sh")"
  "$CODE_BIN" --install-extension "$VSIX" --force >/dev/null && ok "Installed $(basename "$VSIX") (reload VS Code windows to activate)"
else
  printf '  ! Skipped (VS Code CLI "code" not found or --no-vscode)\n'
fi

bold "Done"
echo "  • Telegram: open your bot and send /start"
echo "  • Health:   npm run doctor"
echo "  • Test:     npm run test-notify"
echo "  • Logs:     tail -f \"$CTR_HOME/logs/service.log\""
echo "  • Restart running Copilot CLI sessions (and VS Code) so they load the hooks."
echo "  • Keep the Mac powered on, awake and online while you are away."
