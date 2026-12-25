#!/bin/sh
# Starts the web runner (which also hosts the mock AI provider on :4100), then StudyBuddy on
# :3001. If either exits, the container exits, so the host restarts it.
set -e
APP_DIR="${APP_DIR:-/app}"

wait_for() { # url, name
  i=0
  until wget -qO- "$1" >/dev/null 2>&1; do
    i=$((i + 1))
    if [ "$i" -gt 150 ]; then echo "$2 did not start" >&2; exit 1; fi
    sleep 0.2
  done
}

if [ "$SCAN_ONLY" = "1" ]; then
  # repo scans only: no StudyBuddy and no mock beside the runner, so a scan has the memory to itself
  exec node --experimental-strip-types --no-warnings "$APP_DIR/runner/server.ts"
fi

START_MOCK=1 node --experimental-strip-types --no-warnings "$APP_DIR/runner/server.ts" &
RUNNER_PID=$!
wait_for http://127.0.0.1:4100/__preflight/health "mock provider"

PORT=3001 HOSTNAME=127.0.0.1 node "$APP_DIR/web/apps/sample-app/server.js" &
APP_PID=$!
wait_for http://127.0.0.1:3001/api/health "StudyBuddy"

trap 'kill $RUNNER_PID $APP_PID 2>/dev/null' TERM INT
while kill -0 $RUNNER_PID 2>/dev/null && kill -0 $APP_PID 2>/dev/null; do sleep 1; done
kill $RUNNER_PID $APP_PID 2>/dev/null || true
exit 1
