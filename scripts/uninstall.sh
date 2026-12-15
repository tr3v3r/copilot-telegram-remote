#!/bin/bash
# Removes the launchd agent, Copilot hooks and VS Code extension. Asks before deleting config and data.
set -uo pipefail

ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
CTR_HOME="${CTR_HOME:-$HOME/Library/Application Support/copilot-telegram-remote}"
LABEL="com.copilot-telegram-remote"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
HOOK_FILE="${COPILOT_HOME:-$HOME/.copilot}/hooks/copilot-telegram-remote.json"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null && ok "Stopped launchd agent" || true
[[ -f "$PLIST" ]] && rm -f "$PLIST" && ok "Removed $PLIST"
[[ -f "$HOOK_FILE" ]] && rm -f "$HOOK_FILE" && ok "Removed Copilot hooks ($HOOK_FILE)"

CODE_BIN="$(command -v code || true)"
[[ -z "$CODE_BIN" && -x "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" ]] && CODE_BIN="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
if [[ -n "$CODE_BIN" ]]; then
  "$CODE_BIN" --uninstall-extension local.copilot-telegram-remote >/dev/null 2>&1 && ok "Uninstalled VS Code extension" || true
fi

[[ -d "$CTR_HOME/app" ]] && rm -rf "$CTR_HOME/app" && ok "Removed deployed app ($CTR_HOME/app)"

if [[ -d "$CTR_HOME" ]]; then
  read -r -p "Delete configuration, session database and logs in \"$CTR_HOME\"? [y/N] " answer
  if [[ "$answer" =~ ^[Yy]$ ]]; then
    rm -rf "$CTR_HOME" && ok "Removed $CTR_HOME"
  else
    echo "  Kept $CTR_HOME"
  fi
fi
echo "Uninstalled. Restart running Copilot sessions so they stop loading the hooks."
