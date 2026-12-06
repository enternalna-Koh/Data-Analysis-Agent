#!/bin/sh
set -eu

if [ "$#" -lt 2 ]; then
  echo "Usage: $0 <env-file> <command> [args...]" >&2
  exit 64
fi

env_file="$1"
shift

if [ ! -r "$env_file" ]; then
  echo "Required environment file is missing or unreadable: $env_file" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
. "$env_file"
set +a

exec "$@"
