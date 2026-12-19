# The official Node 22 LTS image has multi-architecture Debian Bookworm builds.
FROM node:22-bookworm-slim AS mcp-deps
WORKDIR /opt/jr-agent/integrations/dot-mcp
RUN chown node:node .
COPY --chown=node:node integrations/dot-mcp/package.json integrations/dot-mcp/package-lock.json ./
USER node
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22-bookworm-slim AS runtime
WORKDIR /opt/jr-agent
ARG JR_AGENT_VERSION=local
LABEL org.opencontainers.image.source="https://github.com/miaowazhongzi821-wq/jr-agent" \
      org.opencontainers.image.version="${JR_AGENT_VERSION}" \
      io.jr-agent.data-format="1"
ENV NODE_ENV=production \
    JOT_DATA=/var/lib/jr-agent

COPY package.json LICENSE NOTICE ./
COPY bin/ ./bin/
COPY connectors/ ./connectors/
COPY docs/ ./docs/
COPY public/ ./public/
COPY src/ ./src/
COPY scripts/migrate-task-dispatch.mjs ./scripts/migrate-task-dispatch.mjs
COPY integrations/dot-mcp/ ./integrations/dot-mcp/
COPY --from=mcp-deps /opt/jr-agent/integrations/dot-mcp/node_modules/ ./integrations/dot-mcp/node_modules/

# Keep application code immutable to the runtime user, even if a source file
# had restrictive permissions in the checkout. A marker lets Docker seed a
# fresh named volume from this directory with the image's ownership and mode.
RUN printf '%s\n' "$JR_AGENT_VERSION" > /opt/jr-agent/.image-version \
    && chmod -R a=rX /opt/jr-agent \
    && install -d -o node -g node -m 0700 "$JOT_DATA" \
    && install -o node -g node -m 0600 /dev/null "$JOT_DATA/.jr-agent-volume"

# The image publishes no ports or secrets. Compose supplies any required
# Docker-only bind controls. Override CMD with the MCP server for that service.
USER node
CMD ["node", "src/server.mjs"]
