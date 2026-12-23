#!/bin/sh
# Starts the mock provider, waits for it, then runs the sample app in the foreground.
# If either process exits, the container exits, so the host restarts it.
set -e
APP_DIR="${APP_DIR:-/app}"

node "$APP_DIR/proxy/src/proxy/server.ts" &
PROXY_PID=$!

i=0
until wget -qO- http://127.0.0.1:4100/__preflight/health >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -gt 50 ]; then echo "mock provider did not start" >&2; exit 1; fi
  sleep 0.2
done

node "$APP_DIR/web/apps/sample-app/server.js" &
APP_PID=$!

trap 'kill $PROXY_PID $APP_PID 2>/dev/null' TERM INT
# Exit as soon as either process stops.
while kill -0 $PROXY_PID 2>/dev/null && kill -0 $APP_PID 2>/dev/null; do sleep 1; done
kill $PROXY_PID $APP_PID 2>/dev/null || true
exit 1
