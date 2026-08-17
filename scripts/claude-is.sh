#!/usr/bin/env bash
# Start the router if it is not already running, then launch Claude Code against
# it. Both environment variables are set for this shell only.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="$(node -e "
  try { console.log(JSON.parse(require('fs').readFileSync('$REPO/config.local.json','utf8')).port || 3456) }
  catch { console.log(3456) }
")"
URL="http://127.0.0.1:$PORT"

if ! curl -fsS "$URL/status" >/dev/null 2>&1; then
  echo "Starting router on $URL ..."
  mkdir -p "$REPO/logs"
  (cd "$REPO" && npm start >>"$REPO/logs/router.log" 2>&1 &)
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
