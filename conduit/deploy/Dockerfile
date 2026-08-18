# Conduit runs anywhere Docker runs. It holds no assumption that inference is
# local, remote, always-on, or on one host - that is entirely config.

FROM node:22-bookworm-slim AS build
WORKDIR /app

# better-sqlite3 may need to compile if no prebuild matches this platform.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

# npx-launched MCP servers need a package manager present; uvx-launched ones
# need Python. Both are optional - drop whichever you do not use.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

# Agents, prompts, and config are mounted, not baked in: adding an agent must
# never require rebuilding the image.
VOLUME ["/app/data"]

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/healthz > /dev/null || exit 1

CMD ["node", "dist/index.js"]
