#!/bin/bash
# Reverses install-launchd.sh. Data (the collector DB) is left in place.
set -euo pipefail
LABEL="com.local.cpamc-collector"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true
rm -f "$PLIST"
echo "Removed $LABEL"
