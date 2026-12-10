# Deployment and operations

## Container image

```sh
docker run --rm -p 3100:3100 -p 9100:9100 \
  -v "$PWD/gateway.yaml:/config/gateway.yaml:ro" -v mcpgw-logs:/logs \
  -e MCP_GATEWAY_TOKENS="agent:$(openssl rand -hex 32)" \
  ghcr.io/htunn/mcp-gateway:0.1.0
```

* Image: `ghcr.io/htunn/mcp-gateway`, tags `X.Y.Z`, `X.Y` and `latest` (prereleases get only their exact tag). Platforms `linux/amd64` and `linux/arm64`, built with SLSA provenance and an SBOM. Pin a version or a digest in production.
* Runs as UID 10001, works with `--read-only`, drops all capabilities; only `/logs` is written. Mount your manifest at `/config/gateway.yaml` (override with `--config`).
* In a container set `server.host: 0.0.0.0` and `server.healthHost: 0.0.0.0` so the published ports are reachable, and keep TLS and network policy in front.
* Verify before you trust it:

  ```sh
  docker buildx imagetools inspect ghcr.io/htunn/mcp-gateway:0.1.0     # provenance and SBOM attestations
  ```

## Kubernetes

[examples/k8s/gateway.yaml](../examples/k8s/gateway.yaml) provides a namespace with the `restricted` Pod Security level, a ConfigMap manifest, a Secret-based token, a 2-replica Deployment (non-root, read-only root filesystem, all capabilities dropped, probes), a Service, and a NetworkPolicy that allows ingress only from an `agents` namespace and egress only to DNS and your legacy subnet. Adapt the image, the legacy CIDR and the tool list.

Notes:

* The gateway is stateless, so replicas need no stickiness. Each replica keeps its **own** audit file: use a persistent volume per pod (a StatefulSet) or ship each file off-host, and verify each file's chain separately.
* Rate limits and concurrency limits are per process, not global.
* Create the token Secret out of band: `kubectl -n mcp-gateway create secret generic mcp-gateway-tokens --from-literal=MCP_GATEWAY_TOKENS="agent:$(openssl rand -hex 32)"`.
* Rolling updates drain: on SIGTERM the gateway returns 503 for new requests, finishes in-flight calls for up to `server.drainMs` (default 10 s), flushes the audit log and exits 0. Keep `terminationGracePeriodSeconds` above `drainMs`.

## Health and metrics

A separate listener (`server.healthPort`, default `127.0.0.1:9100`; `0` disables it) serves:

| Path | Purpose |
|------|---------|
| `/healthz` | Liveness: the process is up. |
| `/readyz` | Readiness: `200` when serving, `503` while draining or when the audit sink is failing. Exposes no tool or configuration detail. |
| `/metrics` | Prometheus text format. |

### Metrics

| Metric | Type | Labels |
|--------|------|--------|
| `mcp_gateway_calls_total` | counter | `tool`, `risk`, `status` |
| `mcp_gateway_call_duration_seconds` | histogram | `tool` |
| `mcp_gateway_policy_denials_total` | counter | `code` |
| `mcp_gateway_approvals_total` | counter | `result` (`granted`, `denied`) |
| `mcp_gateway_audit_write_failures_total` | counter | none |
| `mcp_gateway_http_rejected_total` | counter | `reason` (`origin`, `auth`, `rate_limit`) |
| `mcp_gateway_inflight` | gauge | none |

Unknown tool names are reported as `tool="unknown"`, so label cardinality is bounded by your manifest. With the SDK, call `gateway.metricsText()` from your own endpoint.

### OpenTelemetry

Install the optional peer (`npm i @opentelemetry/api`) and configure your SDK; the gateway emits one span per tool call (`mcp.tool <name>`) with the tool, risk, actor, status, trace id, latency, error code and policy decisions. Arguments are never attached.

### Logs

Structured JSON on stderr (stdout is reserved for the stdio transport). Tool arguments, backend responses and secrets are never logged.

### Alerting

[examples/k8s/alerts.yaml](../examples/k8s/alerts.yaml) has Prometheus rules for: audit write failures (page), health endpoint down (page), sustained policy denials, and slow calls (p99 above 2 s, which includes backend time). Also run `mcp-gateway audit-verify` on a schedule and alert on a non-zero exit or on orphaned intents.

## Sizing

One vCPU and 256 MiB per instance covers the default limits (16 concurrent calls, 1 MiB request bodies, 5 MiB backend responses). Gateway overhead per call is typically under 10 ms at the 95th percentile (measured at about 4.5 ms on a developer laptop with a 16 KiB response). Scale horizontally; there is no shared state.

## Upgrades and rollback

Releases follow [SemVer](https://semver.org). The public API is the SDK exports, the manifest schema, CLI flags, error codes, and the audit record `schema`. While the version is below 1.0, minor releases may contain breaking changes; read the [CHANGELOG](../CHANGELOG.md) first.

1. Run `mcp-gateway --config gateway.yaml --validate` with the new version.
2. Roll out one replica, watch `/readyz` and the denial and failure metrics, then the rest.
3. Roll back by redeploying the previous pinned version or digest; the audit chain is compatible across patch releases.

Maintainer procedures for a bad release are in [RELEASING.md](../RELEASING.md#rolling-back-a-bad-release).

## Troubleshooting

| Symptom | Likely cause |
|---------|--------------|
| Exits with code 2 and `authentication is required` | HTTP transport without `server.auth`. Configure bearer or JWT; `--insecure-no-auth` is for loopback development only. |
| `environment variable X is not set` | A `${X}` reference or an `auth`/`approval` `*Env` key points at a missing variable. |
| Client gets 401 | Wrong or missing `Authorization: Bearer` header, token shorter than 32 bytes, or a JWT with the wrong `iss`, `aud` or an expired `exp`. |
| Client gets 403 | A browser-style request whose `Origin` is not in `allowedOrigins`. |
| Client gets 415 / 406 | The request must be `Content-Type: application/json` and accept `application/json, text/event-stream`. |
| `AUDIT_UNAVAILABLE` | No audit file configured, or the disk is full or read-only. Mutating tools stay refused until it is fixed. |
| `POLICY_READ_ONLY_VIOLATION` | Working as designed. Set `readOnlyMode: false` (or `--allow-write`) plus an approver and an audit file. |
| `APPROVAL_DENIED` with no approver configured | A write or destructive tool needs `policies.approval` (or an SDK hook). |
| `ADAPTER_ERROR` for an HTTP tool | Host missing from `allowedHosts`, backend returned non-2xx or a redirect, the address was blocked, or the response was too large. The audit record's `detail` says which. |
| `INVALID_ARGUMENTS` | Argument names are in `structuredContent.fields`; check your `pattern` and `maxLength`. |
| `/readyz` returns 503 | Draining, or the audit sink is failing. Check `mcp_gateway_audit_write_failures_total` and the disk. |
