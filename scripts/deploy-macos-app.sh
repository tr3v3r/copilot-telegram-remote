#!/bin/bash
# Rebuilds "Copilot Remote.app" from source and (re)installs it into /Applications.
# On launch the app repoints the Copilot hooks + launchd agent at the new bundle and restarts the service.
# Existing settings and history (~/Library/Application Support/copilot-telegram-remote) are kept.
#   ./scripts/deploy-macos-app.sh              native architecture
#   ./scripts/deploy-macos-app.sh --universal  Apple silicon + Intel
set -euo pipefail

ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
die() { printf '  \033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }

SRC="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="/Applications/Copilot Remote.app"
LABEL="com.copilot-telegram-remote"

"$SRC/scripts/build-macos-app.sh" "$@"

svc_pid() { launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | awk '/^\tpid = / {print $3; exit}'; }
OLD_PID="$(svc_pid || true)"

echo "Installing to $TARGET"
for pid in $(pgrep -x CopilotRemote || true); do kill "$pid" 2>/dev/null || true; done
sleep 1
rm -rf "$TARGET"
ditto "$SRC/dist/Copilot Remote.app" "$TARGET"
xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true
open "$TARGET"
ok "Installed and launched"

ENV_FILE="$HOME/Library/Application Support/copilot-telegram-remote/.env"
if [[ ! -f "$ENV_FILE" ]]; then
  echo "  First install: finish setup in the app window (paste your bot token, press Start in Telegram)."
  exit 0
fi
PORT="$(grep -E '^CTR_PORT=' "$ENV_FILE" | cut -d= -f2 || true)"
PORT="${PORT:-7391}"
# The app restarts the service when it sees a new build; wait for a new process that answers.
for _ in $(seq 1 60); do
  PID="$(svc_pid || true)"
  if [[ -n "$PID" && "$PID" != "$OLD_PID" ]] && curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    ok "Service restarted on the new build: 127.0.0.1:$PORT (pid $PID)"
    exit 0
  fi
  sleep 0.5
done
die "Service did not restart. Logs: $HOME/Library/Application Support/copilot-telegram-remote/logs/"
