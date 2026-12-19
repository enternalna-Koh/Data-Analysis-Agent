# syntax=docker/dockerfile:1.7

ARG NODE_BASE_IMAGE=node:24-bookworm-slim
ARG PYTHON_CONNECTOR_BASE_IMAGE=python:3.12-slim-bookworm
ARG PYTHON_QUANT_BASE_IMAGE=python:3.12-slim-bookworm
ARG PYTHON_JUPYTER_BASE_IMAGE=python:3.11-slim-bookworm
ARG BRIEFER_REPO=https://github.com/briefercloud/briefer.git
ARG BRIEFER_COMMIT=2ee5e84b2b40a065cbe37f780e27c228dcbf9174
ARG IMAGE_VERSION=0.1.0
ARG VCS_REF=unknown

# -----------------------------------------------------------------------------
# Shared Node 24 builder with pinned Yarn 1.22.22 and pnpm 11.24.0
# Installed into /opt/build-tools (mirrors deploy/codespaces/setup.sh) to avoid
# colliding with the base image's pre-installed /usr/local/bin/yarn symlink.
# -----------------------------------------------------------------------------
FROM ${NODE_BASE_IMAGE} AS node-build-base
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git openssl python3 make g++ \
 && rm -rf /var/lib/apt/lists/* \
 && npm install --prefix /opt/build-tools --no-audit --no-fund yarn@1.22.22 pnpm@11.24.0
ENV PATH="/opt/build-tools/node_modules/.bin:${PATH}"

# -----------------------------------------------------------------------------
# Graphic Walker dependencies (provides esbuild + vite for analysis & contracts)
# -----------------------------------------------------------------------------
FROM node-build-base AS gw-deps
WORKDIR /app
COPY graphic-walker ./graphic-walker
RUN yarn --cwd /app/graphic-walker install --frozen-lockfile --network-timeout 180000

# -----------------------------------------------------------------------------
# Pinned upstream Briefer checkout (cached separately from local repo edits)
# -----------------------------------------------------------------------------
FROM node-build-base AS briefer-upstream
ARG BRIEFER_REPO
ARG BRIEFER_COMMIT
RUN mkdir -p /opt/briefer \
 && git -C /opt/briefer init -q \
 && git -C /opt/briefer fetch --depth 1 "${BRIEFER_REPO}" "${BRIEFER_COMMIT}" \
 && git -C /opt/briefer checkout --detach FETCH_HEAD \
 && test "$(git -C /opt/briefer rev-parse HEAD)" = "${BRIEFER_COMMIT}"

# -----------------------------------------------------------------------------
# Apply repository overrides and Briefer integration hooks (no runtime secrets)
# -----------------------------------------------------------------------------
FROM briefer-upstream AS briefer-source
WORKDIR /app
COPY --from=gw-deps /app/graphic-walker/package.json /app/graphic-walker/package.json
COPY --from=gw-deps /app/graphic-walker/node_modules /app/graphic-walker/node_modules
COPY package.json ./package.json
COPY analysis-contracts ./analysis-contracts
COPY briefer-integration/contracts ./briefer-integration/contracts
COPY data-platform/connections ./data-platform/connections
COPY deploy/codespaces/briefer-overrides ./deploy/codespaces/briefer-overrides
COPY integrations/briefer-extensions ./integrations/briefer-extensions
COPY scripts/bundle-briefer-contracts.mjs scripts/prepare-briefer.mjs ./scripts/
RUN cp -a /app/deploy/codespaces/briefer-overrides/. /opt/briefer/ \
 && BRIEFER_SOURCE=/opt/briefer node /app/scripts/prepare-briefer.mjs --source-only \
 && test ! -e /app/.runtime

# -----------------------------------------------------------------------------
# Install Briefer dependencies and compile @briefer/{types,database,editor,api}
# Database migrations run at deployment time, never during image build.
# -----------------------------------------------------------------------------
FROM briefer-source AS briefer-builder
WORKDIR /opt/briefer
RUN yarn install --frozen-lockfile --network-timeout 180000 \
 && NODE_OPTIONS="--max-old-space-size=3072" yarn workspace @briefer/types build \
 && NODE_OPTIONS="--max-old-space-size=3072" yarn workspace @briefer/database build \
 && NODE_OPTIONS="--max-old-space-size=3072" yarn workspace @briefer/editor build \
 && NODE_OPTIONS="--max-old-space-size=3072" yarn workspace @briefer/api build

# Prune web app sources and git metadata before copying into runtime Briefer image
FROM briefer-builder AS briefer-pruned
RUN rm -rf /opt/briefer/.git /opt/briefer/apps/web

# -----------------------------------------------------------------------------
# Build embedded Briefer native notebook frontend bundle
# -----------------------------------------------------------------------------
FROM briefer-builder AS native-ui-builder
WORKDIR /app
COPY briefer-integration/native-ui ./briefer-integration/native-ui
RUN npm ci --prefix /app/briefer-integration/native-ui/build-tools --no-audit --no-fund --legacy-peer-deps \
 && BRIEFER_SOURCE=/opt/briefer \
    BRIEFER_BUILD_TOOLS=/app/briefer-integration/native-ui/build-tools \
    BRIEFER_NATIVE_OUTPUT=/app/briefer-integration/dist \
    BRIEFER_NATIVE_UI=/app/briefer-integration/native-ui \
    BRIEFER_EXTENSIONS=/app/integrations/briefer-extensions \
    node /app/briefer-integration/native-ui/build.mjs

# -----------------------------------------------------------------------------
# Root, data-platform, and DSH profile Node dependencies
# -----------------------------------------------------------------------------
FROM node-build-base AS root-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY vendor/sheetjs ./vendor/sheetjs
RUN npm ci --no-audit --no-fund

FROM node-build-base AS data-platform-deps
WORKDIR /app/data-platform
COPY data-platform/package.json data-platform/package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node-build-base AS dsh-profile-deps
WORKDIR /app
COPY integrations/patches ./integrations/patches
COPY dsh-web/profiles/web/package.json dsh-web/profiles/web/pnpm-lock.yaml dsh-web/profiles/web/pnpm-workspace.yaml ./dsh-web/profiles/web/
RUN pnpm --dir /app/dsh-web/profiles/web install --frozen-lockfile

# -----------------------------------------------------------------------------
# Sync component boundaries and build Graphic Analysis & Notebook browser assets
# -----------------------------------------------------------------------------
FROM node-build-base AS analysis-builder
ARG IMAGE_VERSION
ARG VCS_REF
WORKDIR /app
COPY analysis-contracts ./analysis-contracts
COPY briefer-integration ./briefer-integration
COPY data-platform ./data-platform
COPY graphic-analysis ./graphic-analysis
COPY integrations ./integrations
COPY packages ./packages
COPY scripts ./scripts
COPY semantic-modeling ./semantic-modeling
COPY deploy/docker/runtime/write-build-id.mjs ./deploy/docker/runtime/write-build-id.mjs
COPY vtable/packages/vtable/package.json ./vtable/packages/vtable/package.json
COPY --from=root-deps /app/package.json /app/package-lock.json ./
COPY --from=root-deps /app/node_modules ./node_modules
COPY --from=root-deps /app/vendor ./vendor
COPY --from=gw-deps /app/graphic-walker ./graphic-walker
COPY --from=dsh-profile-deps /app/dsh-web ./dsh-web
COPY --from=native-ui-builder /app/briefer-integration/dist ./briefer-integration/dist
RUN node /app/scripts/build-analysis.mjs \
 && IMAGE_VERSION="${IMAGE_VERSION}" VCS_REF="${VCS_REF}" node /app/deploy/docker/runtime/write-build-id.mjs /app/dsh-web/profiles/web \
 && rm -rf /app/.runtime

# -----------------------------------------------------------------------------
# Python SQLAlchemy private connector dependencies
# -----------------------------------------------------------------------------
FROM ${PYTHON_CONNECTOR_BASE_IMAGE} AS connector-builder
WORKDIR /app/data-platform/connector-python
RUN pip install --no-cache-dir 'uv==0.9.4'
COPY data-platform/connector-python/pyproject.toml data-platform/connector-python/uv.lock ./
COPY data-platform/connector-python/run.py ./
COPY data-platform/connector-python/dsh_connector ./dsh_connector
RUN uv sync --project /app/data-platform/connector-python --python python3.12 --frozen --no-dev

# -----------------------------------------------------------------------------
# Locked Python 3.12 quantitative engine dependencies (no runtime data/secrets)
# -----------------------------------------------------------------------------
FROM ${PYTHON_QUANT_BASE_IMAGE} AS quant-engine-builder
WORKDIR /app/quant-engine
RUN pip install --no-cache-dir 'uv==0.9.4'
COPY quant-engine/pyproject.toml quant-engine/uv.lock ./
COPY quant-engine/run.py ./
COPY quant-engine/quant_engine ./quant_engine
RUN uv sync --project /app/quant-engine --python python3.12 --frozen --no-dev

# =============================================================================
# Final Image 1: briefer (Briefer API + Prisma migrations)
# =============================================================================
FROM ${NODE_BASE_IMAGE} AS briefer
ARG IMAGE_VERSION
ARG VCS_REF
LABEL org.opencontainers.image.title="Data-Analysis-Agent Briefer API" \
      org.opencontainers.image.version="${IMAGE_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}"
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates openssl \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node-build-base /opt/build-tools /opt/build-tools
ENV PATH="/opt/build-tools/node_modules/.bin:${PATH}"
COPY --from=briefer-pruned --chown=1000:1000 /opt/briefer /opt/briefer
COPY --chmod=0755 deploy/docker/runtime/run-with-env.sh /app/deploy/docker/runtime/run-with-env.sh
RUN mkdir -p /var/lib/briefer/runs && chown 1000:1000 /var/lib/briefer/runs
USER node
WORKDIR /opt/briefer/apps/api
EXPOSE 8094
CMD ["/app/deploy/docker/runtime/run-with-env.sh", "/run/dsh-secrets/services/briefer-api.env", "node", "--max-old-space-size=1536", "dist/src/index.js"]

# =============================================================================
# Final Image 2: data-api (Data Platform API + init + data-init)
# =============================================================================
FROM ${NODE_BASE_IMAGE} AS data-api
ARG IMAGE_VERSION
ARG VCS_REF
LABEL org.opencontainers.image.title="Data-Analysis-Agent Data Platform API" \
      org.opencontainers.image.version="${IMAGE_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}"
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY analysis-contracts ./analysis-contracts
COPY data-platform ./data-platform
COPY graphic-analysis/file-adapter ./graphic-analysis/file-adapter
COPY integrations/briefer-extensions/python-output-contract.js ./integrations/briefer-extensions/python-output-contract.js
COPY deploy/docker/runtime/init.mjs deploy/docker/runtime/data-init.mjs ./deploy/docker/runtime/
COPY --chmod=0755 deploy/docker/runtime/run-with-env.sh ./deploy/docker/runtime/run-with-env.sh
COPY --from=root-deps /app/package.json ./package.json
COPY --from=root-deps /app/node_modules ./node_modules
COPY --from=data-platform-deps /app/data-platform/package.json ./data-platform/package.json
COPY --from=data-platform-deps /app/data-platform/node_modules ./data-platform/node_modules
RUN rm -rf /app/data-platform/connector-python /app/data-platform/tests \
 && mkdir -p /var/lib/data-platform/files \
 && chown 1000:1000 /var/lib/data-platform/files
USER node
EXPOSE 8096
CMD ["/app/deploy/docker/runtime/run-with-env.sh", "/run/dsh-secrets/services/data-api.env", "node", "data-platform/service/server.mjs"]

# =============================================================================
# Final Image 3: web (DSH Web Workbench)
# =============================================================================
FROM ${NODE_BASE_IMAGE} AS web
ARG IMAGE_VERSION
ARG VCS_REF
LABEL org.opencontainers.image.title="Data-Analysis-Agent Web Workbench" \
      org.opencontainers.image.version="${IMAGE_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}"
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY analysis-contracts ./analysis-contracts
COPY briefer-integration ./briefer-integration
COPY data-platform ./data-platform
COPY deploy/codespaces/cordis.patch.yml ./deploy/codespaces/cordis.patch.yml
COPY graphic-analysis ./graphic-analysis
COPY integrations ./integrations
COPY packages ./packages
COPY semantic-modeling ./semantic-modeling
COPY --from=root-deps /app/package.json ./package.json
COPY --from=root-deps /app/node_modules ./node_modules
COPY --from=analysis-builder --chown=1000:1000 /app/dsh-web/profiles/web /opt/dsh-image/profiles/web
COPY --from=analysis-builder /app/briefer-integration/dist ./briefer-integration/dist
COPY --from=analysis-builder /app/graphic-analysis/dist ./graphic-analysis/dist
RUN rm -rf /app/briefer-integration/native-ui/build-tools \
           /app/data-platform/connector-python \
           /app/data-platform/tests \
           /app/data-platform/seed \
           /app/.runtime \
 && mkdir -p /app/dsh-web /app/.runtime \
 && chown 1000:1000 /app/dsh-web /app/.runtime
COPY --chmod=0755 deploy/docker/runtime/dsh-web-entrypoint.sh deploy/docker/runtime/run-with-env.sh ./deploy/docker/runtime/
COPY deploy/docker/runtime/dsh-web-ingress.mjs ./deploy/docker/runtime/
ENV DSH_HOME=/app/dsh-web
USER node
EXPOSE 3081
ENTRYPOINT ["/app/deploy/docker/runtime/dsh-web-entrypoint.sh"]

# =============================================================================
# Final Image 4: connector (Private Python SQLAlchemy Connector)
# =============================================================================
FROM ${PYTHON_CONNECTOR_BASE_IMAGE} AS connector
ARG IMAGE_VERSION
ARG VCS_REF
LABEL org.opencontainers.image.title="Data-Analysis-Agent Python SQL Connector" \
      org.opencontainers.image.version="${IMAGE_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}"
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd -g 1000 appuser \
 && useradd -m -u 1000 -g 1000 appuser
COPY --from=connector-builder --chown=1000:1000 /app/data-platform/connector-python /app/data-platform/connector-python
COPY data-platform/connections/sql-policy.json /app/data-platform/connections/sql-policy.json
COPY --chmod=0755 deploy/docker/runtime/run-with-env.sh /app/deploy/docker/runtime/run-with-env.sh
USER appuser
WORKDIR /app/data-platform/connector-python
EXPOSE 8097
CMD ["/app/deploy/docker/runtime/run-with-env.sh", "/run/dsh-secrets/services/data-connector.env", "/app/data-platform/connector-python/.venv/bin/python", "run.py"]

# =============================================================================
# Final Image 5: jupyter (Briefer Jupyter Python Kernel)
# Mirrors deploy/codespaces/Jupyter.Dockerfile
# =============================================================================
FROM ${PYTHON_JUPYTER_BASE_IMAGE} AS jupyter
ARG IMAGE_VERSION
ARG VCS_REF
LABEL org.opencontainers.image.title="Data-Analysis-Agent Jupyter Kernel" \
      org.opencontainers.image.version="${IMAGE_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}"
RUN groupadd -g 1000 jupyteruser && useradd -m -u 1000 -g 1000 jupyteruser
RUN apt-get update \
 && apt-get install -y --no-install-recommends libgomp1 \
 && rm -rf /var/lib/apt/lists/*
COPY deploy/codespaces/kernel-requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir -r /tmp/requirements.txt && rm -f /tmp/requirements.txt
COPY deploy/codespaces/quant_market.py /tmp/quant_market.py
RUN install -m 0644 /tmp/quant_market.py "$(python -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])')/quant_market.py" \
 && rm -f /tmp/quant_market.py
COPY --from=briefer-source /opt/briefer/apps/api/jupyter_briefer_extension /tmp/extension
RUN pip install --no-cache-dir /tmp/extension \
 && jupyter server extension enable jupyter_briefer_extension --sys-prefix \
 && rm -rf /tmp/extension
COPY --chmod=0755 deploy/docker/runtime/run-with-env.sh /usr/local/bin/run-with-env.sh
USER jupyteruser
WORKDIR /home/jupyteruser
EXPOSE 8888
CMD ["/usr/local/bin/run-with-env.sh", "/run/jupyter-secrets/jupyter.env", "jupyter", "server", "--ip=0.0.0.0", "--port=8888", "--no-browser", "--ServerApp.root_dir=/home/jupyteruser", "--ZMQChannelsWebsocketConnection.iopub_data_rate_limit=1.0e10", "--ZMQChannelsWebsocketConnection.iopub_msg_rate_limit=1.0e6"]

# =============================================================================
# Final Image 6: quant-engine (Private Quantitative Research Engine)
# =============================================================================
FROM ${PYTHON_QUANT_BASE_IMAGE} AS quant-engine
ARG IMAGE_VERSION
ARG VCS_REF
LABEL org.opencontainers.image.title="Data-Analysis-Agent Quantitative Engine" \
      org.opencontainers.image.version="${IMAGE_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}"
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates libgomp1 \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd -g 1000 quantuser \
 && useradd -m -u 1000 -g 1000 quantuser \
 && mkdir -p /var/lib/quant-lake \
 && chown 1000:1000 /var/lib/quant-lake
COPY --from=quant-engine-builder --chown=1000:1000 /app/quant-engine /app/quant-engine
COPY --chmod=0755 deploy/docker/runtime/run-with-env.sh /usr/local/bin/run-with-env.sh
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 QUANT_LAKE_DIR=/var/lib/quant-lake
USER quantuser
WORKDIR /app/quant-engine
EXPOSE 8098
CMD ["/usr/local/bin/run-with-env.sh", "/run/quant-secrets/quant-engine.env", "/app/quant-engine/.venv/bin/python", "run.py"]
