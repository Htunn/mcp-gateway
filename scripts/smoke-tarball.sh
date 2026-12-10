#!/usr/bin/env bash
# Installs a packed tarball into a clean consumer project and exercises CJS, ESM and the CLI (ADR-002, AC-24).
# Usage: scripts/smoke-tarball.sh <path-to-tgz>
set -euo pipefail

TGZ="$(cd "$(dirname "${1:?usage: smoke-tarball.sh <tgz>}")" && pwd)/$(basename "$1")"
DIR="$(mktemp -d)"
trap 'rm -rf "$DIR"' EXIT
cd "$DIR"

npm init -y >/dev/null
npm install --silent --no-audit --no-fund "$TGZ" "zod@^4"

node -e '
  const m = require("@htunn/mcp-gateway");
  const e = require("@htunn/mcp-gateway/express");
  const f = require("@htunn/mcp-gateway/fastify");
  for (const [name, fn] of [["createMcpGateway", m.createMcpGateway], ["mcpMiddleware", e.mcpMiddleware], ["mcpPlugin", f.mcpPlugin]]) {
    if (typeof fn !== "function") { console.error("CJS export missing:", name); process.exit(1); }
  }
'
node --input-type=module -e '
  import { createMcpGateway } from "@htunn/mcp-gateway";
  import { mcpPlugin } from "@htunn/mcp-gateway/fastify";
  import schema from "@htunn/mcp-gateway/schemas/gateway.schema.json" with { type: "json" };
  if (typeof createMcpGateway !== "function" || typeof mcpPlugin !== "function" || !schema.properties) process.exit(1);
'

EXPECTED="$(node -p 'require("@htunn/mcp-gateway/package.json").version')"
[ "$(npx --no-install mcp-gateway --version)" = "$EXPECTED" ] || { echo "CLI version mismatch" >&2; exit 1; }

printf 'version: "1.0"\nserver: { name: smoke, version: "1", transport: stdio }\n' > gateway.yaml
npx --no-install mcp-gateway --config gateway.yaml --validate | grep -q "configuration ok"
[ "$(npx --no-install mcp-gateway --config /nonexistent.yaml >/dev/null 2>&1; echo $?)" = 2 ]

echo "tarball smoke test passed ($EXPECTED)"
