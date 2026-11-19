#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
if [[ ! -f .runtime/cloud/setup-complete ]]; then echo 'Setup has not completed; run bash deploy/codespaces/setup.sh.'; exit 0; fi
exec 8>.runtime/cloud/start.lock
flock -n 8 || { echo 'Start already in progress.'; exit 0; }
running=false
if [[ -f .runtime/cloud/supervisor.pid ]]; then
  pid=$(cat .runtime/cloud/supervisor.pid)
  if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null && [[ "$(tr '\0' ' ' < "/proc/$pid/cmdline")" == *deploy/codespaces/start.mjs* ]]; then
    running=true
  fi
fi
if [[ "$running" == false ]]; then
  bash deploy/codespaces/wait-for-docker.sh
  docker compose -f deploy/codespaces/compose.yaml up -d --wait
  # The lifecycle shell may end immediately after postStartCommand. Detach its
  # process group and wait for actual readiness before reporting success.
  nohup setsid node deploy/codespaces/start.mjs >.runtime/cloud/supervisor.log 2>&1 8>&- 9>&- </dev/null &
  pid=$!
  echo "$pid" >.runtime/cloud/supervisor.pid
fi
deadline=$((SECONDS + 180))
while (( SECONDS < deadline )); do
  if ! kill -0 "$pid" 2>/dev/null; then
    echo 'DSH supervisor stopped; inspect .runtime/cloud/supervisor.log.' >&2
    exit 1
  fi
  if node deploy/codespaces/status.mjs >/dev/null 2>&1; then
    echo 'DSH services ready. Port 3081 must remain private.'
    exit 0
  fi
  sleep 2
done
echo 'DSH services did not become ready within 180 seconds; run the status command and inspect service logs.' >&2
exit 1
