#!/usr/bin/env bash
set -euo pipefail

# Docker-in-Docker may still be starting when the dev container lifecycle runs.
deadline=$((SECONDS + 120))
until timeout 5 docker info >/dev/null 2>&1; do
  if (( SECONDS >= deadline )); then
    echo 'Docker did not become ready within 120 seconds; check the Docker daemon.' >&2
    exit 1
  fi
  sleep 2
done
