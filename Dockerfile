# syntax=docker/dockerfile:1
# Multi-stage build: compile TypeScript, then ship only production dependencies.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run build \
 && npm prune --omit=dev --ignore-scripts

FROM node:22-alpine AS runtime
LABEL io.modelcontextprotocol.server.name="io.github.cshipleygit/switchboard" \
      org.opencontainers.image.title="switchboard" \
      org.opencontainers.image.description="Open-source MCP server for ServiceNow" \
      org.opencontainers.image.source="https://github.com/cshipleygit/switchboard" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
# The base image's unprivileged "node" user; no secrets are baked in.
# Pass SN_* variables at run time (docker run -e ...) or mount a config file.
USER node
# Default is stdio. HTTP mode in a container needs --allow-remote with
# --behind-proxy or TLS flags (see the docs); it is an advanced setup.
ENTRYPOINT ["node", "dist/bin.js", "serve"]
