#!/bin/bash
# Runs the coordinator and the web app together in the `app` container (see Dockerfile).
# Stopping the container stops both; if either one exits, the other is stopped too, so Docker restarts the pair.
set -u

# The web app proves to the coordinator that a call comes from a signed-in user with this password.
# Both run here and share the environment, so a fresh one per start is enough.
export JETT_INTERNAL_TOKEN="${JETT_INTERNAL_TOKEN:-$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')}"

jett-coordinator & api=$!
(cd /app/web && exec node server.js) & web=$!

stop() { kill -TERM "$api" "$web" 2>/dev/null; }
trap stop TERM INT
wait -n "$api" "$web"
code=$?
stop
wait "$api" "$web"
exit "$code"
