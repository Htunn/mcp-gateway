# @htunn/mcp-gateway

[![npm](https://img.shields.io/npm/v/@htunn/mcp-gateway)](https://www.npmjs.com/package/@htunn/mcp-gateway)
[![CI](https://github.com/Htunn/mcp-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/Htunn/mcp-gateway/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Governed [Model Context Protocol](https://modelcontextprotocol.io) (MCP) gateway for legacy systems. It sits between AI agents and your Node.js apps, SOAP/XML or REST services, and command-line tools, and enforces a fixed policy pipeline on every tool call: authentication, schema validation, a read/write gate, human approval, PII redaction, output limits and a tamper-evident audit trail.

```
AuthN/RBAC -> schema validation -> read/write gate -> approval -> audit intent -> adapter -> redact + truncate -> audit result
```

Two ways to run it:

| Mode | Use when | How |
|------|----------|-----|
| **Embedded** | You own a Node.js app (Express, Fastify, `node:http`) | `createMcpGateway()` and mount `gateway.handler()` |
| **Sidecar** | The system is not Node, or you cannot change it | `npx @htunn/mcp-gateway --config gateway.yaml` |

## Architecture: where it sits next to a legacy monolith

```mermaid
flowchart LR
    subgraph Clients["AI clients"]
        C1["Claude Desktop / Cursor"]
        C2["Custom agent or orchestrator"]
    end

    subgraph Edge["Network edge (you operate)"]
        TLS["TLS reverse proxy / ingress"]
    end

    subgraph Embedded["Mode 1: Embedded (Node.js monolith process)"]
        direction TB
        APP["Legacy Node.js app<br/>Express / Fastify / node:http"]
        GW1["@htunn/mcp-gateway SDK<br/>gateway.handler() on /mcp"]
        FN["In-process functions<br/>services, DAOs, modules"]
        APP --- GW1
        GW1 -->|"function adapter"| FN
    end

    subgraph Sidecar["Mode 2: Sidecar (separate process or container)"]
        direction TB
        GW2["mcp-gateway CLI<br/>gateway.yaml manifest"]
        AD["HTTP / SOAP adapter<br/>CLI adapter"]
        GW2 --> AD
    end

    subgraph Legacy["Legacy estate (unchanged)"]
        SOAP["SOAP / XML services"]
        REST["Internal REST APIs"]
        BIN["CLI binaries and scripts"]
        DB[("Databases<br/>via existing services only")]
    end

    subgraph Gov["Governance and operations"]
        IDP["Identity provider<br/>JWT / bearer tokens"]
        HITL["Approval service<br/>callback or signed webhook"]
        AUD[("Audit JSONL<br/>hash chain")]
        OBS["Prometheus / OpenTelemetry"]
    end

    C1 -->|"MCP over Streamable HTTP or stdio"| TLS
    C2 -->|"MCP over Streamable HTTP"| TLS
    TLS --> GW1
    TLS --> GW2

    AD -->|"escaped templates, allowed hosts only"| SOAP
    AD --> REST
    AD -->|"execFile-style, no shell"| BIN
    FN --> DB
    SOAP --> DB
    REST --> DB

    GW1 -. "authenticate" .-> IDP
    GW2 -. "authenticate" .-> IDP
    GW1 -. "write / destructive" .-> HITL
    GW2 -. "write / destructive" .-> HITL
    GW1 --> AUD
    GW2 --> AUD
    GW1 --> OBS
    GW2 --> OBS
```

The legacy systems are never exposed to agents directly. Every call enters through the gateway, runs the same policy pipeline (see the flow below), and reaches the backend only through a declared tool.

> Requires **Node.js 22 or newer**. Node 20 is end-of-life; on older hosts, run the sidecar in a container instead of embedding. Linux and macOS are supported; the CLI adapter's process-group handling is POSIX-only, so on Windows use the HTTP adapter or the container.

### Container image

```sh
docker run --rm -p 3100:3100 -p 9100:9100 \
  -v "$PWD/gateway.yaml:/config/gateway.yaml:ro" -v mcpgw-logs:/logs \
  -e MCP_GATEWAY_TOKENS="agent:$(openssl rand -hex 32)" \
  ghcr.io/htunn/mcp-gateway:latest
```

The image runs as a non-root user (UID 10001), works with a read-only root filesystem (only `/logs` is written), and is published for `linux/amd64` and `linux/arm64` with provenance and an SBOM. Set `server.host: 0.0.0.0` and `server.healthHost: 0.0.0.0` in the manifest for container networking and keep TLS and network policy in front of it. A Kubernetes example is in [examples/k8s](examples/k8s/gateway.yaml). Pin a version tag or digest in production.

## Embedded in 10 lines

```js
const express = require("express");
const { z } = require("zod");
const { createMcpGateway, bearerAuthenticator } = require("@htunn/mcp-gateway");

const app = express();
const gateway = createMcpGateway({ name: "erp", version: "1.0.0" }, { audit: { jsonlPath: "./logs/audit.jsonl" } });
gateway.registerTool({
  name: "get_invoice", description: "Fetch an invoice", risk: "read",
  inputSchema: z.object({ id: z.string().regex(/^INV-\d{6}$/) }),
  execute: ({ id }) => legacyInvoiceService.find(id),
});
const authenticate = bearerAuthenticator([{ label: "agent", token: process.env.MCP_TOKEN }]); // >= 32 bytes
app.use("/mcp", gateway.handler({ authenticate, allowedOrigins: [] }));
```

`zod` is a peer dependency (`npm i @htunn/mcp-gateway zod`). The handler is a plain `(req, res) => Promise<void>`, so it also works with Fastify (`@htunn/mcp-gateway/fastify`) and bare `node:http`. A full example lives in [examples/express-cjs](examples/express-cjs/server.cjs).

## Sidecar from YAML

```yaml
version: "1.0"
server:
  name: erp-legacy-gateway
  version: 0.1.0
  transport: http            # stdio | http
  auth: { type: bearer, tokensEnv: MCP_GATEWAY_TOKENS }   # "agent:<32+ chars>[:role1|role2]"
policies:
  readOnlyMode: true
  redaction: { jsonFields: [ssn, nric] }
  audit: { jsonlPath: ./logs/mcp-audit.jsonl }
tools:
  - name: get_customer_invoice
    description: Fetch invoice details from the legacy billing SOAP service
    risk: read
    inputSchema:
      invoiceId: { type: string, pattern: "^INV-[0-9]{6}$", maxLength: 10, required: true }
    outputFields: [InvoiceId, Amount, Status]
    adapter:
      type: http
      method: POST
      url: http://legacy-erp.internal:8080/ws/BillingService
      allowedHosts: [legacy-erp.internal:8080]
      headers: { Content-Type: "text/xml; charset=utf-8", SOAPAction: GetInvoice, Authorization: "Bearer ${ERP_TOKEN}" }
      bodyEncoding: xml
      bodyTemplate: |
        <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>
          <GetInvoice><InvoiceId>{{invoiceId}}</InvoiceId></GetInvoice>
        </soap:Body></soap:Envelope>
```

```sh
MCP_GATEWAY_TOKENS="agent:$(openssl rand -hex 32)" ERP_TOKEN=... npx @htunn/mcp-gateway --config gateway.yaml
```

Editor validation: add `# yaml-language-server: $schema=node_modules/@htunn/mcp-gateway/schemas/gateway.schema.json` to the top of the file. More examples: [SOAP](examples/sidecar-soap/gateway.yaml), [CLI over stdio](examples/sidecar-cli/gateway.yaml), [Kubernetes](examples/k8s/gateway.yaml).

### CLI

```
mcp-gateway --config <file> [--allow-write] [--insecure-no-auth] [--insecure-skip-tls-verify] [--validate] [--log-level <level>]
mcp-gateway audit-verify <audit.jsonl...> [--report-orphans]
```

Exit codes: `0` ok, `1` runtime failure, `2` configuration error (the message names the offending path and never echoes secret values). On `SIGTERM` the gateway stops accepting requests, waits up to `server.drainMs` (default 10 s) for in-flight calls, flushes the audit log and exits `0`.

Health endpoints (separate port, default `127.0.0.1:9100`): `/healthz`, `/readyz`, `/metrics` (Prometheus).

## How a tool call flows

```mermaid
sequenceDiagram
    autonumber
    participant A as AI agent (MCP client)
    participant G as Gateway
    participant P as Approver (hook or webhook)
    participant L as Audit log (JSONL hash chain)
    participant B as Legacy system

    A->>G: POST /mcp tools/call (bearer or JWT)
    G->>G: Check Origin, authenticate, rate limit
    alt rejected at the edge
        G-->>A: 403 / 401 / 429 (no tool logic runs)
    end
    G->>G: Look up tool, check role, validate arguments (strict schema)
    G->>G: Read/write gate (read-only mode by default)
    alt write or destructive tool
        G->>P: Approval request (redacted arguments + hash)
        P-->>G: approved / denied (no answer = denied)
        alt denied
            G->>L: Result record (denied)
            G-->>A: APPROVAL_DENIED
        end
        G->>L: Intent record (fsync)
        alt audit cannot be written
            G-->>A: AUDIT_UNAVAILABLE (backend not called)
        end
    end
    G->>B: Adapter call (escaped template, host allow-list, timeout)
    B-->>G: JSON, XML or text response
    G->>G: Project, redact, strip control characters, truncate
    G->>L: Result record (ok or error)
    G-->>A: Tool result, or error code + traceId (no backend details)
```

Rejections before the adapter (unknown tool, forbidden, invalid arguments, read-only violation) skip straight to the result record and return a code with no backend detail.

## What it enforces

| Control | Behaviour |
|---------|-----------|
| Authentication | HTTP refuses to start without bearer, JWT (HS256 / RS256 / ES256 with `iss`, `aud`, `exp` checks) or a host callback. `--insecure-no-auth` works on loopback only. |
| Origin and exposure | Binds `127.0.0.1` by default; a present `Origin` header must be allow-listed (403 otherwise); 1 MiB body cap; 60 requests/min per actor; 16 concurrent calls. |
| Read-only by default | `readOnlyMode: true` rejects every `write`/`destructive` tool with `POLICY_READ_ONLY_VIOLATION`. |
| Approval | `destructive` always needs an approval hook; `write` needs one unless the tool sets `approval: none`. No hook, a denial, an error or a timeout all mean **denied**. Webhook approver with HMAC signing is built in. |
| Input validation | Strict Zod schemas: unknown keys rejected, strings length-capped (default 1024). |
| Outbound safety | Values only fill declared slots, escaped for their context (XML, JSON, form, URL); fixed host + `allowedHosts`; no redirects; loopback/link-local/metadata addresses blocked at connect time; response size caps. CLI tools run with `shell: false`, an argv array, a scrubbed environment and process-group kill on timeout. |
| Output safety | Backend response is parsed (JSON or XML), optionally projected to `outputFields`, redacted (keys at any depth, NRIC, SSN, Luhn-valid card numbers, bearer tokens, your regexes), stripped of control characters, then truncated. |
| Errors | Clients only ever see a code plus a fixed message. Stack traces, IPs and SQL text stay in the (redacted) audit record. |
| Audit | Append-only JSONL, mode `0600`, SHA-256 hash chain, rotation. Mutating calls write an *intent* record first and are refused with `AUDIT_UNAVAILABLE` if it cannot be persisted. |

Error codes: `TOOL_NOT_FOUND`, `FORBIDDEN`, `INVALID_ARGUMENTS`, `POLICY_READ_ONLY_VIOLATION`, `APPROVAL_DENIED`, `AUDIT_UNAVAILABLE`, `RATE_LIMITED`, `ADAPTER_TIMEOUT`, `ADAPTER_ERROR`, `INTERNAL_ERROR`. They are returned as MCP tool results with `isError: true` and `structuredContent: { code, traceId }`.

### Honest limits

* The audit log is **tamper-evident, not tamper-proof**: `audit-verify` detects edits, deletions in the middle and reordering, but not removal of the newest records. Ship the file to WORM storage or a log service for real immutability.
* Redaction is pattern and key based; it cannot find PII it does not know about. Prefer `outputFields` allow-lists for sensitive tools.
* The gateway limits the size and strips hidden characters from backend data, but it cannot prevent prompt injection that is part of legitimate data.
* The manifest is code-equivalent (it chooses commands and URLs). Keep it under change control with file mode `0640` or stricter.
* HTTP is plain; terminate TLS in a reverse proxy or ingress. The security controls are designed with IM8, NIST SP 800-53 and OWASP LLM Top 10 in mind; that is an alignment aid, not a certification.
* Transport: stateless Streamable HTTP and stdio only; no sessions, no standalone SSE stream, no legacy HTTP+SSE.

## Development

```sh
npm ci
npm run lint && npm run typecheck && npm test
npm run check:package    # publint + are-the-types-wrong on the packed tarball
npm run build
```

See [CONTRIBUTING.md](CONTRIBUTING.md), [RELEASING.md](RELEASING.md) and [SECURITY.md](SECURITY.md).

## License

Apache-2.0
