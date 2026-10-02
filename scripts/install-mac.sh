#!/bin/bash
# Install (or reinstall) the nightly Mac data backup. Safe to re-run.
# This replaces and reloads the live com.anthony.mac-data-backup LaunchAgent
# only; the 3:30 AM church job (scripts/install.sh) is not touched.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="com.anthony.mac-data-backup"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/mac-data-backup"

echo "Installing $LABEL..."
cp "$HERE/launchagent/$LABEL.plist" "$PLIST"
chmod 600 "$PLIST"

# bootout first so a re-run picks up plist changes instead of silently keeping
# the old schedule loaded.
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"

echo
echo "Loaded. It will run every night at 4:30 AM."
launchctl list | grep "$LABEL" || echo "  (not showing in launchctl list — check the log)"
echo
echo "Run it now with:   launchctl kickstart -k gui/$(id -u)/$LABEL"
echo "See what it did:   tail -40 ~/Library/Logs/mac-data-backup/backup.log"
echo "Check backups:     cd '$HERE' && npm run mac:status && npm run mac:verify"
