# syntax=docker/dockerfile:1
# Sidecar image. Pin the base image by digest in your registry mirror (Dependabot keeps the tag fresh).
FROM node:22-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsup.config.ts ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /src/package.json ./package.json
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY --from=build /src/schemas ./schemas
# zod is a peer dependency; it is installed here because the sidecar needs it at runtime.
RUN npm install --no-save --ignore-scripts --no-audit --no-fund zod@4 && npm cache clean --force
RUN mkdir -p /logs /config && chown -R 10001:10001 /logs
USER 10001:10001
EXPOSE 3100 9100
VOLUME ["/logs"]
ENTRYPOINT ["node", "/app/dist/cli.js"]
CMD ["--config", "/config/gateway.yaml"]
