#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ -f "${SCRIPT_DIR}/deploy/docker/compose.yaml" ]]; then
  COMPOSE_DIR="${SCRIPT_DIR}/deploy/docker"
elif [[ -f "${SCRIPT_DIR}/compose.yaml" ]]; then
  COMPOSE_DIR="${SCRIPT_DIR}"
else
  echo "Error: Could not find deploy/docker/compose.yaml or compose.yaml next to deploy.sh." >&2
  exit 1
fi

COMPOSE_FILE="${COMPOSE_DIR}/compose.yaml"
BUILD_COMPOSE_FILE="${COMPOSE_DIR}/compose.build.yaml"
DEFAULT_ENV_FILE="${COMPOSE_DIR}/.env"

ACTION="up"
SERVICE=""
DO_BUILD=false
DO_PULL=false
ENV_FILE=""

usage() {
  cat <<'EOF'
Data-Analysis-Agent deployment entrypoint for Ubuntu 24.04 x64 (Docker Engine + Compose v2).
Calls the shared full-stack Compose definition in deploy/docker/compose.yaml.

Usage:
  ./deploy.sh [command] [options]

Commands:
  up                Start or update the full stack and wait for readiness (default)
  status            Show container status and health
  url               Print the website address and private login link
  logs [service]    Follow logs for all services or a single service
  stop              Stop running containers without removing containers or volumes
  down              Stop and remove containers without deleting persistent volumes
  help              Show this help message

Options:
  --build           Build versioned images locally from source using compose.build.yaml before starting
  --pull            Pull configured versioned images before starting
  --env-file PATH   Use a custom Compose env file (defaults to deploy/docker/.env if present)
  -h, --help        Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    up|status|url|logs|stop|down|help)
      ACTION="$1"
      shift
      if [[ "$ACTION" == "logs" && $# -gt 0 && "$1" != -* ]]; then
        SERVICE="$1"
        shift
      fi
      ;;
    --build)
      DO_BUILD=true
      shift
      ;;
    --pull)
      DO_PULL=true
      shift
      ;;
    --env-file)
      [[ $# -ge 2 ]] || { echo "Error: --env-file requires a path." >&2; exit 2; }
      ENV_FILE="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$ACTION" == "help" ]]; then
  usage
  exit 0
fi

if [[ -n "$ENV_FILE" ]]; then
  [[ -f "$ENV_FILE" ]] || { echo "Error: Specified env file not found: $ENV_FILE" >&2; exit 1; }
elif [[ -f "$DEFAULT_ENV_FILE" ]]; then
  ENV_FILE="$DEFAULT_ENV_FILE"
fi

read_env_value() {
  local key="$1"
  local default_val="$2"
  local current="${!key:-}"
  if [[ -n "$current" ]]; then
    printf '%s' "$current"
    return
  fi
  if [[ -n "$ENV_FILE" && -f "$ENV_FILE" ]]; then
    local line
    line="$(grep -E "^[[:space:]]*${key}=" "$ENV_FILE" | tail -n 1 || true)"
    if [[ -n "$line" ]]; then
      local val="${line#*=}"
      val="${val%$'\r'}"
      val="${val#\"}"
      val="${val%\"}"
      val="${val#\'}"
      val="${val%\'}"
      if [[ -n "$val" ]]; then
        printf '%s' "$val"
        return
      fi
    fi
  fi
  printf '%s' "$default_val"
}

preflight_check() {
  local os_name arch
  os_name="$(uname -s)"
  arch="$(uname -m)"

  if [[ "$os_name" != "Linux" ]]; then
    echo "Error: deploy.sh supports Ubuntu 24.04 x64 (Linux) only; detected OS '${os_name}'." >&2
    echo "On Windows 11 x64, use .\\deploy.ps1 instead." >&2
    exit 1
  fi

  if [[ "$arch" != "x86_64" ]]; then
    echo "Error: v1 supports x86_64 only; detected architecture '${arch}' (ARM64 is not supported in v1)." >&2
    exit 1
  fi

  if [[ -r /etc/os-release ]]; then
    local os_id os_ver
    os_id="$(sed -n 's/^ID=//p' /etc/os-release | tr -d '"' | head -n 1)"
    os_ver="$(sed -n 's/^VERSION_ID=//p' /etc/os-release | tr -d '"' | head -n 1)"
    if [[ "$os_id" != "ubuntu" || "$os_ver" != "24.04" ]]; then
      echo "Warning: v1 targets Ubuntu 24.04 x64; detected ${os_id:-unknown} ${os_ver:-unknown}. Continuing because Docker Engine will be checked next." >&2
    fi
  fi

  if ! command -v docker >/dev/null 2>&1; then
    echo "Error: 'docker' CLI not found. Install Docker Engine and the Docker Compose plugin first." >&2
    exit 1
  fi

  local info_err
  if ! info_err="$(docker info --format '{{.OSType}}|{{.Architecture}}' 2>&1)"; then
    echo "Error: Cannot connect to the Docker daemon." >&2
    echo "Details: ${info_err}" >&2
    echo "Hint: Start the docker service (sudo systemctl enable --now docker) and ensure your user is in the 'docker' group or run with sudo." >&2
    exit 1
  fi

  local docker_os docker_arch
  docker_os="${info_err%%|*}"
  docker_arch="${info_err#*|}"
  if [[ "$docker_os" != "linux" ]]; then
    echo "Error: Docker daemon must run Linux containers; detected OSType '${docker_os}'." >&2
    exit 1
  fi
  if [[ "$docker_arch" != "x86_64" && "$docker_arch" != "amd64" ]]; then
    echo "Error: Docker daemon must target x86_64/amd64; detected '${docker_arch}'." >&2
    exit 1
  fi

  if ! docker compose version >/dev/null 2>&1; then
    echo "Error: 'docker compose' (Compose v2 plugin) is not installed. Install docker-compose-plugin." >&2
    exit 1
  fi
}

build_compose_args() {
  COMPOSE_ARGS=(compose --project-directory "$COMPOSE_DIR" -f "$COMPOSE_FILE")
  if [[ -n "$ENV_FILE" ]]; then
    COMPOSE_ARGS+=(--env-file "$ENV_FILE")
  fi
}

extract_login_url() {
  local effective_port="$1"
  local logs_output url
  logs_output="$(docker "${COMPOSE_ARGS[@]}" logs --no-color --tail=200 dsh-web 2>/dev/null || true)"
  url="$(printf '%s\n' "$logs_output" | grep -oE 'dsh web:[[:space:]]+http://127\.0\.0\.1:3081/[^[:space:])]+' | sed -E 's/^dsh web:[[:space:]]+//' | tail -n 1 || true)"
  if [[ -n "$url" && "$effective_port" != "3081" ]]; then
    url="http://127.0.0.1:${effective_port}/${url#http://127.0.0.1:3081/}"
  fi
  printf '%s' "$url"
}

report_access() {
  local wait_for_url="$1"
  local effective_port url
  effective_port="$(read_env_value DSH_PORT "3081")"

  url=""
  local attempts=1
  if [[ "$wait_for_url" == "true" ]]; then
    attempts=15
  fi

  local i
  for ((i = 1; i <= attempts; i++)); do
    url="$(extract_login_url "$effective_port")"
    if [[ -n "$url" ]]; then
      break
    fi
    if (( i < attempts )); then
      sleep 1
    fi
  done

  echo ""
  echo "Website entry (host loopback): http://127.0.0.1:${effective_port}"
  if [[ -n "$url" ]]; then
    echo "Private login link (contains credentials; do not share or commit):"
    echo "  ${url}"
  else
    echo "Login link is not yet present in dsh-web logs. Run './deploy.sh url' or:"
    echo "  docker compose -f \"${COMPOSE_FILE}\" logs dsh-web"
  fi
}

preflight_check
build_compose_args

case "$ACTION" in
  up)
    if [[ "$DO_BUILD" == true ]]; then
      [[ -f "$BUILD_COMPOSE_FILE" ]] || { echo "Error: --build requires ${BUILD_COMPOSE_FILE} and the repository source tree." >&2; exit 1; }
      echo "Building versioned images locally from source..."
      BUILD_ARGS=(compose --project-directory "$COMPOSE_DIR" -f "$COMPOSE_FILE" -f "$BUILD_COMPOSE_FILE")
      if [[ -n "$ENV_FILE" ]]; then
        BUILD_ARGS+=(--env-file "$ENV_FILE")
      fi
      docker "${BUILD_ARGS[@]}" build
    fi

    if [[ "$DO_PULL" == true ]]; then
      echo "Pulling versioned images..."
      docker "${COMPOSE_ARGS[@]}" pull
    fi

    echo "Starting full-stack services via ${COMPOSE_FILE}..."
    if ! docker "${COMPOSE_ARGS[@]}" up -d --wait; then
      echo "" >&2
      echo "Error: Failed to start services." >&2
      echo "If prebuilt images are not published yet for your DAA_IMAGE_PREFIX/DAA_IMAGE_TAG, build locally with:" >&2
      echo "  ./deploy.sh up --build" >&2
      echo "Inspect logs with: ./deploy.sh logs" >&2
      exit 1
    fi

    echo ""
    echo "All services are healthy and ready:"
    docker "${COMPOSE_ARGS[@]}" ps
    report_access true
    ;;
  status)
    docker "${COMPOSE_ARGS[@]}" ps
    ;;
  url)
    report_access false
    ;;
  logs)
    if [[ -n "$SERVICE" ]]; then
      docker "${COMPOSE_ARGS[@]}" logs -f "$SERVICE"
    else
      docker "${COMPOSE_ARGS[@]}" logs -f
    fi
    ;;
  stop)
    docker "${COMPOSE_ARGS[@]}" stop
    echo "Services stopped. Persistent volumes were preserved."
    ;;
  down)
    docker "${COMPOSE_ARGS[@]}" down
    echo "Containers removed. Persistent volumes were preserved (no -v flag used)."
    ;;
esac
