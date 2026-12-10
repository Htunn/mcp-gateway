# syntax=docker/dockerfile:1
# Sidecar image for @htunn/mcp-gateway. Every dependency version comes from package-lock.json.

FROM node:22-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsup.config.ts ./
COPY src ./src
COPY scripts/gen-schema.mjs ./scripts/gen-schema.mjs
RUN npm run build

FROM node:22-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
# zod is a peer dependency that the sidecar needs at runtime; it is present in the lockfile tree.
RUN npm ci --omit=dev --ignore-scripts && test -d node_modules/zod && npm cache clean --force

FROM node:22-alpine
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="mcp-gateway" \
      org.opencontainers.image.description="Governed MCP gateway sidecar for legacy systems" \
      org.opencontainers.image.source="https://github.com/Htunn/mcp-gateway" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /src/package.json ./package.json
COPY --from=build /src/dist ./dist
COPY --from=build /src/schemas ./schemas
RUN mkdir -p /logs /config && chown 10001:10001 /logs
USER 10001:10001
EXPOSE 3100 9100
VOLUME ["/logs"]
ENTRYPOINT ["node", "/app/dist/cli.js"]
CMD ["--config", "/config/gateway.yaml"]
