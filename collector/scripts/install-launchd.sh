#!/bin/bash
# Installs the CPAMC collector as a per-user launchd agent. Not run automatically.
set -euo pipefail
LABEL="com.local.cpamc-collector"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
BUN="${BUN:-$(command -v bun)}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/cpamc-collector.log"
# Run from a copy outside ~/Documents: macOS privacy protection (TCC) blocks
# launchd agents from reading ~/Documents, ~/Desktop and ~/Downloads without a
# consent prompt, which would leave the service hung in open(). The collector
# only needs its own sources plus the built panel (dist/index.html).
APP="${CPAMC_APP_DIR:-$HOME/.cpamc-collector/app}"
[ -f "$REPO/dist/index.html" ] || { echo "dist/index.html missing: run 'bun run build' first" >&2; exit 1; }
[ -n "$BUN" ] || { echo "bun not found on PATH (set BUN=/path/to/bun)" >&2; exit 1; }
mkdir -p "$APP/collector" "$APP/dist" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
rsync -a --delete "$REPO/collector/src/" "$APP/collector/src/"
cp "$REPO/dist/index.html" "$APP/dist/index.html"
chmod -R go-rwx "$HOME/.cpamc-collector"
cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$BUN</string>
    <string>run</string>
    <string>$APP/collector/src/main.ts</string>
  </array>
  <key>WorkingDirectory</key><string>$APP</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
PLIST_EOF
chmod 644 "$PLIST"
# Reload if already loaded, then bootstrap.
launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true
# bootout returns before the job is fully gone; retry bootstrap briefly to
# avoid launchctl's transient "Input/output error".
for _ in 1 2 3 4 5; do
  launchctl bootstrap "gui/$UID" "$PLIST" 2>/dev/null && break
  sleep 1
done
launchctl print "gui/$UID/$LABEL" >/dev/null
echo "Installed $LABEL from $APP (log: $LOG). Re-run after rebuilding to redeploy."
