# Dockerfile (Multi-stage)

# ==========================================
# Stage 0: Node base with Debian security updates
# ==========================================
# The upstream node image can lag behind trixie-security, so pending Debian
# updates are applied here for every stage that builds on it.
FROM node:24.24.0-trixie-slim AS node-base

RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*


# ==========================================
# Stage 0b: Node + pnpm (build tooling only)
# ==========================================
FROM node-base AS node-pnpm

RUN npm config set fetch-retries 5 \
    && npm config set fetch-retry-factor 2 \
    && npm config set fetch-retry-mintimeout 20000 \
    && npm config set fetch-retry-maxtimeout 120000 \
    && npm config set registry https://registry.npmjs.org/ \
    && npm install -g pnpm@12.28.0


# ==========================================
# Stage 1: Builder
# ==========================================
FROM node-pnpm AS builder

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod=false
ENV NODE_ENV=production

# Build Args need to be declared BEFORE the build step
# Vite bakes VITE_* env vars into the static bundle at build time
ARG VITE_COMMIT_HASH
ARG VITE_BUILD_DATE
ARG VITE_REPO_URL
ARG VITE_BRANCH
ARG VITE_VERSION

# Copy source code
COPY client ./client
COPY server ./server
COPY shared ./shared
COPY scripts ./scripts
COPY tsconfig.json ./
COPY tsup.config.ts ./
COPY vite.config.ts ./
COPY vitest.config.ts ./
COPY vitest.server.config.ts ./
COPY vitest.client.config.ts ./
COPY eslint.config.js ./
COPY docker-entrypoint.sh ./
COPY run.sh ./
COPY run.ps1 ./

# Cache the compact GeoNames dataset in the image so reverse geocoding never
# depends on network access at runtime.
RUN node scripts/download-geonames-data.mjs

# Bundle the DB-IP Lite IP geolocation databases (CC BY 4.0) to fill locations
# that CrowdSec left empty, again without network access at runtime.
RUN node scripts/download-ipgeo-data.mjs

# Build the application with VITE_* variables available
RUN pnpm exec vite build \
    && pnpm exec tsup \
    && pnpm prune --prod


# ==========================================
# Stage 2: Shared runner
# ==========================================
# Common to the regular and the rootless image. It has no USER and no gosu;
# the stages below add one or the other.
# The app runs with plain node, so the runner starts from node-base instead of
# node-pnpm, and the package managers bundled with the node image (npm, npx,
# corepack, yarn) are removed. Their vendored dependencies (tar, glob,
# minimatch, ...) are a recurring source of fixable CVEs in image scans.
FROM node-base AS runner

RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
        /opt/yarn-v* \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /usr/local/bin/yarn /usr/local/bin/yarnpkg

WORKDIR /app

# Build Args (metadata)
ARG VITE_COMMIT_HASH
ARG VITE_BUILD_DATE
ARG VITE_REPO_URL
ARG VITE_BRANCH
ARG VITE_VERSION
ARG DOCKER_IMAGE_REF=theduffman85/crowdsec-web-ui

# Set Runtime Environment Variables
ENV VITE_COMMIT_HASH=$VITE_COMMIT_HASH
ENV VITE_BUILD_DATE=$VITE_BUILD_DATE
ENV VITE_REPO_URL=$VITE_REPO_URL
ENV VITE_BRANCH=$VITE_BRANCH
ENV VITE_VERSION=$VITE_VERSION
ENV DOCKER_IMAGE_REF=$DOCKER_IMAGE_REF
ENV NODE_ENV=production
# The server records the port it listens on here for the health check
ENV HEALTHCHECK_PORT_FILE=/tmp/crowdsec-web-ui.port

# Copy backend dependencies from builder
COPY --from=builder /app/node_modules ./node_modules

# Copy built application artifacts
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/geonames ./geonames
COPY --from=builder /app/ipgeo ./ipgeo

# Copy runtime files (package.json provides "type": "module" for dist/)
COPY package.json ./
COPY pnpm-workspace.yaml ./
COPY scripts ./scripts
COPY docker-entrypoint.sh /usr/local/bin/

# Set permissions
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# Pre-create data directory with correct ownership
# This ensures Docker named volumes inherit the right permissions
RUN mkdir -p /app/data && chown node:node /app/data

# Expose port
EXPOSE 3000

# Health check against the port the server actually listens on
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "/app/dist/server/healthcheck.js"]

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/server/index.js"]


# ==========================================
# Stage 3: Rootless image (tags *-rootless)
# ==========================================
# Starts as the unprivileged 'node' user (1000:1000) and never changes file
# ownership, so it needs no capabilities and meets the Kubernetes Pod Security
# Standards "restricted" profile. Mounted data directories must already be
# writable by the container user (host chown, or fsGroup on Kubernetes).
# /app/data is group 0 writable so platforms that assign a random UID with
# GID 0 (OpenShift) can use the image's directory for named volumes.
FROM runner AS rootless

ENV IMAGE_VARIANT=rootless

RUN chgrp 0 /app/data && chmod g+rwX /app/data

USER 1000:1000


# ==========================================
# Stage 4: Root-start runner
# ==========================================
# Starts as root so the entrypoint can give /app/data to 'node' before it
# drops privileges with gosu. Security updates are applied in node-base.
FROM runner AS runner-root

RUN apt-get update \
    && apt-get install -y --no-install-recommends gosu \
    && rm -rf /var/lib/apt/lists/*


# ==========================================
# Stage 5: Load-test runner
# ==========================================
FROM runner-root AS loadtest

# Keep synthetic data away from /app/data so this image can replace the regular
# image in an existing deployment without touching its mounted database.
ENV LOADTEST_DB_DIR="/tmp/crowdsec-web-ui-load-test" \
    LOADTEST_PROFILE="default"

COPY docker-loadtest-entrypoint.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/docker-loadtest-entrypoint.sh

ENTRYPOINT ["docker-loadtest-entrypoint.sh"]
CMD ["node", "dist/server/load-test-server.js"]


# Keep the regular image as the default target for plain `docker build` calls.
FROM runner-root AS production
