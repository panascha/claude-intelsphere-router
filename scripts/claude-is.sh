#!/usr/bin/env bash
# Start the router if it is not already running, then launch Claude Code against
# it. Both environment variables are set for this shell only.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Self-update: pull only if this is a git clone with git available (ZIP
# downloads have no .git). Every failure is a warning, never fatal. New code
# lands on the NEXT launch — bash has already read this file.
PULLED=false
if [ -d "$REPO/.git" ] && command -v git >/dev/null 2>&1; then
  BEFORE="$(git -C "$REPO" rev-parse HEAD 2>/dev/null || true)"
  if git -C "$REPO" pull --ff-only >/dev/null 2>&1; then
    AFTER="$(git -C "$REPO" rev-parse HEAD 2>/dev/null || true)"
    if [ -n "$BEFORE" ] && [ -n "$AFTER" ] && [ "$BEFORE" != "$AFTER" ]; then
      PULLED=true
      echo "[claude-is] updated $BEFORE -> $AFTER (restart to pick up router changes)"
    fi
  else
    echo "[claude-is] git pull skipped (offline / dirty / detached)"
  fi
fi

# Prereq: Node 20+ (package.json engines). Cannot install it for the user.
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Install Node 20+ from https://nodejs.org/ then re-run." >&2
  exit 1
fi
NODE_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
if [ "${NODE_MAJOR:-0}" -lt 20 ]; then
  echo "Node $(node -v) is too old. Install Node 20+ from https://nodejs.org/ then re-run." >&2
  exit 1
fi

# Prereq: Claude Code CLI — this one we can install, so offer it.
if ! command -v claude >/dev/null 2>&1; then
  printf "Claude Code CLI ('claude') is not installed. Install with npm now? [Y/n] "
  read -r ANS
  if [ -z "$ANS" ] || [[ "$ANS" =~ ^[Yy] ]]; then
    npm i -g @anthropic-ai/claude-code || { echo "Claude Code install failed" >&2; exit 1; }
  else
    echo "Claude Code is required. Install it, then re-run." >&2
    exit 1
  fi
fi

# Dependencies: install when node_modules is absent OR the pull moved HEAD
# (which may have bumped package.json/lock while node_modules stayed put).
if [ ! -d "$REPO/node_modules" ] || $PULLED; then
  echo "Installing dependencies (npm install) ..."
  (cd "$REPO" && npm install --silent)
fi

# Auto-prereq: prompt for key if config.local.json missing or apiKey empty/placeholder
CONFIG="$REPO/config.local.json"
NEEDS_KEY=false

# The node calls below run from $REPO and use relative paths: MSYS mangles an
# absolute Windows path ("/d/...") into node, which then resolves it as
# "D:\d\...". Relative paths are safe on every platform.
if [ ! -f "$CONFIG" ]; then
  NEEDS_KEY=true
else
  KEY_VAL="$(cd "$REPO" && node -e "try{process.stdout.write(JSON.parse(require('fs').readFileSync('config.local.json','utf8')).intelsphere?.apiKey||'')}catch(_){}")"
  if [ -z "$KEY_VAL" ] || [ "$KEY_VAL" = "PASTE_YOUR_INTELSPHERE_API_KEY_HERE" ]; then
    NEEDS_KEY=true
  fi
fi

if $NEEDS_KEY; then
  echo ""
  printf "Enter your IntelSphere API Key: "
  read -r API_KEY
  if [ -z "$API_KEY" ]; then
    echo "No key provided - aborting" >&2
    exit 1
  fi
  (cd "$REPO" && node -e "
    const fs = require('fs');
    const example = JSON.parse(fs.readFileSync('config.example.json','utf8'));
    example.intelsphere = example.intelsphere || {};
    example.intelsphere.apiKey = process.argv[1];
    fs.writeFileSync('config.local.json', JSON.stringify(example, null, 2) + '\n');
  " "$API_KEY")
  echo "Saved config.local.json"
fi

# Read the port with sed rather than node: `node -e` is CommonJS while this
# package is ESM, and its console output is colourised on a TTY — both of which
# silently produced a wrong port here.
PORT=""
if [ -f "$CONFIG" ]; then
  PORT="$(sed -n 's/.*"port"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$CONFIG" | head -1)"
fi
PORT="${PORT:-3456}"
URL="http://127.0.0.1:$PORT"

if ! curl -fsS "$URL/status" >/dev/null 2>&1; then
  echo "Starting router on $URL ..."
  mkdir -p "$REPO/logs"
  LOG="$REPO/logs/router.log"
  # Simple rotation: roll at ~5 MB, keep one previous generation.
  if [ -f "$LOG" ] && [ "$(wc -c <"$LOG")" -gt 5242880 ]; then
    mv -f "$LOG" "$LOG.1"
  fi
  (cd "$REPO" && npm start >>"$LOG" 2>&1 &)
  for _ in $(seq 1 30); do
    curl -fsS "$URL/status" >/dev/null 2>&1 && break
    sleep 1
  done
  curl -fsS "$URL/status" >/dev/null 2>&1 || {
    echo "Router did not come up — see $REPO/logs/router.log" >&2
    exit 1
  }
fi

export ANTHROPIC_BASE_URL="$URL"
export ANTHROPIC_AUTH_TOKEN="${ANTHROPIC_AUTH_TOKEN:-dummy}"
exec claude "$@"
