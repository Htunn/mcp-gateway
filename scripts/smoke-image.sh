#!/usr/bin/env bash
# Smoke test for the sidecar container image (SPEC-002 AC-25).
# Usage: scripts/smoke-image.sh <image>
set -euo pipefail

IMAGE="${1:?usage: smoke-image.sh <image>}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="mcpgw-smoke-$$"
VOLUME="mcpgw-smoke-logs-$$"
TOKEN="smoke-$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Same hardening as the Kubernetes example: non-root, read-only root filesystem, no capabilities.
RUN_FLAGS=(--user 10001:10001 --read-only --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp
  -v "$HERE/smoke-gateway.yaml:/config/gateway.yaml:ro" -v "$VOLUME:/logs" -e "MCP_GATEWAY_TOKENS=agent:$TOKEN")

echo "== version"
docker run --rm "$IMAGE" --version

echo "== runs as non-root by default"
docker run --rm --entrypoint node "$IMAGE" -e 'if (process.getuid() === 0) { console.error("running as root"); process.exit(1) } console.log("uid", process.getuid())'

echo "== validate manifest with a read-only root filesystem and writable /logs only"
docker run --rm "${RUN_FLAGS[@]}" "$IMAGE" --config /config/gateway.yaml --validate

echo "== root filesystem really is read-only"
if docker run --rm "${RUN_FLAGS[@]}" --entrypoint node "$IMAGE" -e 'require("fs").writeFileSync("/app/x","x")' 2>/dev/null; then
  echo "root filesystem is writable" >&2
  exit 1
fi

echo "== serves traffic, answers health checks, drains on SIGTERM"
docker run -d --name "$NAME" "${RUN_FLAGS[@]}" -p 127.0.0.1:0:3100 -p 127.0.0.1:0:9100 "$IMAGE" --config /config/gateway.yaml >/dev/null
MCP_PORT="$(docker port "$NAME" 3100/tcp | head -n1 | sed 's/.*://')"
HEALTH_PORT="$(docker port "$NAME" 9100/tcp | head -n1 | sed 's/.*://')"

READY=0
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$HEALTH_PORT/readyz" >/dev/null 2>&1; then READY=1; break; fi
  sleep 1
done
[ "$READY" = 1 ] || { echo "gateway did not become ready" >&2; docker logs "$NAME" >&2; exit 1; }

curl -fsS "http://127.0.0.1:$HEALTH_PORT/healthz" | grep -q '"ok"'
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$MCP_PORT/mcp" -H 'content-type: application/json' -d '{}')" = 401 ]
call() {
  curl -fsS -X POST "http://127.0.0.1:$MCP_PORT/mcp" \
    -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d "$1"
}
call '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | grep -q '"ping"'
call '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"ping","arguments":{}}}' | grep -q 'pong'

docker stop -t 15 "$NAME" >/dev/null
CODE="$(docker inspect -f '{{.State.ExitCode}}' "$NAME")"
[ "$CODE" = 0 ] || { echo "expected exit code 0 after SIGTERM, got $CODE" >&2; docker logs "$NAME" >&2; exit 1; }

echo "== audit log was written to /logs and verifies"
docker run --rm --user 10001:10001 -v "$VOLUME:/logs" --entrypoint node "$IMAGE" /app/dist/cli.js audit-verify /logs/mcp-audit.jsonl | grep -q 'audit verification ok: 1 records'

echo "image smoke test passed"
