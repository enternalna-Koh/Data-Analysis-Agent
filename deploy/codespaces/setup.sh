#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
if [[ "$(uname -s)" != Linux ]]; then echo 'This setup is for the isolated Linux trial.' >&2; exit 1; fi
mkdir -p .runtime/cloud
exec 9>.runtime/cloud/setup.lock
flock -n 9 || { echo 'Setup already running.'; exit 1; }
node -e 'if(Number(process.versions.node.split(".")[0])<24)throw Error("Node 24 is required")'
bash deploy/codespaces/wait-for-docker.sh
npm ci --no-audit --no-fund
npm install --prefix .runtime/cloud/tools --no-audit --no-fund yarn@1.22.22 pnpm@11.24.0
export PATH="$PWD/.runtime/cloud/tools/node_modules/.bin:$PATH"
yarn --cwd graphic-walker install --frozen-lockfile --network-timeout 180000
pnpm --dir dsh-web/profiles/web install --frozen-lockfile
npm ci --prefix data-platform --no-audit --no-fund
npm ci --prefix briefer-integration/native-ui/build-tools --no-audit --no-fund --legacy-peer-deps
python3.12 -m venv .runtime/cloud/uv
.runtime/cloud/uv/bin/pip install 'uv==0.9.4'
.runtime/cloud/uv/bin/uv sync --project data-platform/connector-python --python python3.12 --frozen --no-dev

export BRIEFER_SOURCE="$PWD/.runtime/cloud/briefer"
if [[ ! -d "$BRIEFER_SOURCE/.git" ]]; then
  mkdir -p "$BRIEFER_SOURCE"
  git -C "$BRIEFER_SOURCE" init -q
fi
# A failed fetch leaves a Git directory with no checkout. Retry the pinned
# fetch on the next setup; configure.mjs verifies HEAD before any overlays.
if ! git -C "$BRIEFER_SOURCE" rev-parse --verify --quiet HEAD >/dev/null; then
  git -C "$BRIEFER_SOURCE" fetch --depth 1 https://github.com/briefercloud/briefer.git 2ee5e84b2b40a065cbe37f780e27c228dcbf9174
  git -C "$BRIEFER_SOURCE" checkout --detach FETCH_HEAD
fi
node deploy/codespaces/configure.mjs --prepare
node scripts/prepare-briefer.mjs
node deploy/codespaces/configure.mjs
yarn --cwd "$BRIEFER_SOURCE" install --frozen-lockfile --network-timeout 180000
docker compose -f deploy/codespaces/compose.yaml up -d --build --wait

node deploy/codespaces/build-briefer.mjs
BRIEFER_BUILD_TOOLS="$PWD/briefer-integration/native-ui/build-tools" \
BRIEFER_NATIVE_OUTPUT="$PWD/briefer-integration/dist" \
BRIEFER_NATIVE_UI="$PWD/briefer-integration/native-ui" \
BRIEFER_EXTENSIONS="$PWD/integrations/briefer-extensions" \
node briefer-integration/native-ui/build.mjs
node scripts/build-analysis.mjs
touch .runtime/cloud/setup-complete
bash deploy/codespaces/start.sh
