#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
DOCKERFILE="${SCRIPT_DIR}/Dockerfile"

PREFIX="${DAA_IMAGE_PREFIX:-ghcr.io/enternalna-koh/data-analysis-agent}"
TAG="${DAA_IMAGE_TAG:-}"
PLATFORM="${DAA_PLATFORM:-linux/amd64}"
PUSH=false
NO_CACHE=false

usage() {
  cat <<'EOF'
Build and tag reproducible linux/amd64 container images for Data-Analysis-Agent.

Usage:
  bash deploy/docker/build-images.sh [options]

Options:
  --tag <version>      Image version tag (default: package.json version, e.g. 0.1.0)
  --prefix <prefix>    Image repository prefix (default: ghcr.io/enternalna-koh/data-analysis-agent)
  --platform <plat>    Target platform (default: linux/amd64)
  --no-cache           Disable Docker build cache
  --push               Push images after building (disabled by default)
  -h, --help           Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tag)
      [[ $# -ge 2 ]] || { echo "Error: --tag requires a value." >&2; exit 2; }
      TAG="$2"
      shift 2
      ;;
    --prefix)
      [[ $# -ge 2 ]] || { echo "Error: --prefix requires a value." >&2; exit 2; }
      PREFIX="$2"
      shift 2
      ;;
    --platform)
      [[ $# -ge 2 ]] || { echo "Error: --platform requires a value." >&2; exit 2; }
      PLATFORM="$2"
      shift 2
      ;;
    --no-cache)
      NO_CACHE=true
      shift
      ;;
    --push)
      PUSH=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$TAG" ]]; then
  if command -v node >/dev/null 2>&1; then
    TAG="$(node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8')).version" "${REPO_ROOT}/package.json")"
  else
    TAG="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${REPO_ROOT}/package.json" | head -n 1)"
  fi
fi

if [[ -z "$TAG" ]]; then
  echo "Error: Could not determine image tag; pass --tag <version>." >&2
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: docker CLI is not installed." >&2
  exit 1
fi

docker info >/dev/null 2>&1 || { echo "Error: Docker daemon is not reachable." >&2; exit 1; }

VCS_REF="unknown"
if command -v git >/dev/null 2>&1 && git -C "$REPO_ROOT" rev-parse --verify --quiet HEAD >/dev/null; then
  VCS_REF="$(git -C "$REPO_ROOT" rev-parse --short=12 HEAD)"
fi

TARGETS=(data-api briefer connector jupyter web quant-engine)

echo "Building ${#TARGETS[@]} images (prefix=${PREFIX}, tag=${TAG}, vcs_ref=${VCS_REF}, platform=${PLATFORM})..."

USE_BUILDX=false
if docker buildx version >/dev/null 2>&1; then
  USE_BUILDX=true
fi

for target in "${TARGETS[@]}"; do
  image="${PREFIX}-${target}:${TAG}"
  echo "==> Building target '${target}' -> ${image}"
  cmd=(docker)
  if [[ "$USE_BUILDX" == true ]]; then
    cmd+=(buildx build --platform "$PLATFORM")
    if [[ "$PUSH" == true ]]; then
      cmd+=(--push)
    else
      cmd+=(--load)
    fi
  else
    cmd+=(build --platform "$PLATFORM")
  fi
  if [[ "$NO_CACHE" == true ]]; then
    cmd+=(--no-cache)
  fi
  cmd+=(
    -f "$DOCKERFILE"
    --target "$target"
    --build-arg "IMAGE_VERSION=${TAG}"
    --build-arg "VCS_REF=${VCS_REF}"
    -t "$image"
    "$REPO_ROOT"
  )
  "${cmd[@]}"
  if [[ "$USE_BUILDX" == false && "$PUSH" == true ]]; then
    docker push "$image"
  fi
done

echo ""
echo "Completed image build for tag ${TAG}:"
for target in "${TARGETS[@]}"; do
  echo "  - ${PREFIX}-${target}:${TAG}"
done
echo ""
echo "Start with:"
echo "  DAA_IMAGE_PREFIX=${PREFIX} DAA_IMAGE_TAG=${TAG} docker compose -f deploy/docker/compose.yaml up -d --wait"
