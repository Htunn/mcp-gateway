# @htunn/mcp-gateway

[![npm version](https://img.shields.io/npm/v/@htunn/mcp-gateway?logo=npm)](https://www.npmjs.com/package/@htunn/mcp-gateway)
[![npm downloads](https://img.shields.io/npm/dm/@htunn/mcp-gateway?logo=npm)](https://www.npmjs.com/package/@htunn/mcp-gateway)
[![CI](https://github.com/Htunn/mcp-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/Htunn/mcp-gateway/actions/workflows/ci.yml)
[![node](https://img.shields.io/node/v/@htunn/mcp-gateway)](https://nodejs.org)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**Give AI agents safe access to legacy systems.** `@htunn/mcp-gateway` is a governed [Model Context Protocol](https://modelcontextprotocol.io) (MCP) gateway: it turns your Node.js monolith, SOAP/XML services, REST APIs or command-line tools into MCP tools, and puts a fixed policy pipeline in front of every call.

```
auth + roles → schema validation → read/write gate → human approval → audit → legacy call → redact + truncate → audit
```

[Quick start](#quick-start) · [Documentation](#documentation) · [How it works](#how-it-works) · [Security](#security) · [Changelog](CHANGELOG.md)

## Why

Pointing an autonomous agent straight at a legacy backend is risky: endpoints have no read/write boundary, responses are huge or full of personal data, errors leak internals, and nobody can later say who did what. This gateway sits in between and makes the safe path the default.

## Features

* **Two ways to run it.** Embed the SDK in a Node.js app (Express, Fastify, `node:http`), or run the zero-code sidecar from a YAML manifest (`npx`, or a container).
* **Safe by default.** Read-only mode on, authentication required for HTTP, strict argument schemas, unknown arguments rejected.
* **Human in the loop.** `write` and `destructive` tools need an approval (callback or HMAC-signed webhook); no answer means no.
* **Hardened adapters.** HTTP/SOAP with escaped templates, host allow-lists, no redirects and SSRF address screening; CLI with no shell, a scrubbed environment and process-group kill.
* **Data protection.** Key and pattern redaction (NRIC, SSN, card numbers, tokens, your own), `outputFields` allow-lists, output size caps, SOAP/XML to JSON conversion.
* **Tamper-evident audit.** Append-only JSONL with a SHA-256 hash chain, intent records for every mutating call, and a built-in `audit-verify` command.
* **Operable.** Health, readiness and Prometheus metrics, optional OpenTelemetry spans, graceful drain on SIGTERM, multi-arch container image.
* **Supply-chain aware.** npm provenance, CycloneDX SBOM and checksums on every release; two runtime dependencies.

## Install

Requires **Node.js 22 or newer** (Linux or macOS; see [compatibility](#compatibility)).

```sh
npm install @htunn/mcp-gateway zod      # embedded SDK (zod 4 is a peer dependency)
npx @htunn/mcp-gateway --help           # sidecar, no install needed
```

## Quick start

### Embedded in your app

```ts
import express from "express";
import { z } from "zod";
import { createMcpGateway, bearerAuthenticator } from "@htunn/mcp-gateway";

const app = express();
const gateway = createMcpGateway({ name: "erp", version: "1.0.0" }, { audit: { jsonlPath: "./logs/audit.jsonl" } });

gateway.registerTool({
  name: "get_invoice",
  description: "Fetch an invoice from the legacy billing module",
  risk: "read",
  inputSchema: z.object({ id: z.string().regex(/^INV-\d{6}$/) }),
  execute: ({ id }) => legacyInvoiceService.find(id),
});

// Authentication is mandatory; tokens must be at least 32 bytes (openssl rand -hex 32)
const authenticate = bearerAuthenticator([{ label: "agent", token: process.env.MCP_TOKEN! }]);
app.use("/mcp", gateway.handler({ authenticate, allowedOrigins: [] }));

app.listen(3000, "127.0.0.1");
```

The handler is a plain `(req, res)` function, so Fastify and bare `node:http` work too (see the [API reference](docs/api.md#mounting-in-a-framework)). CommonJS works the same way with `require`.

### As a sidecar (no code)

Describe the tools in `gateway.yaml`:

```yaml
version: "1.0"
server:
  name: erp-legacy-gateway
  version: 0.1.0
  transport: http
  auth: { type: bearer, tokensEnv: MCP_GATEWAY_TOKENS }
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
      headers: { Content-Type: "text/xml; charset=utf-8", SOAPAction: GetInvoice }
      bodyEncoding: xml
      bodyTemplate: |
        <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>
          <GetInvoice><InvoiceId>{{invoiceId}}</InvoiceId></GetInvoice>
        </soap:Body></soap:Envelope>
```

```sh
export MCP_GATEWAY_TOKENS="agent:$(openssl rand -hex 32)"
npx @htunn/mcp-gateway --config gateway.yaml
```

Or with Docker (`linux/amd64` and `linux/arm64`):

```sh
docker run --rm -p 3100:3100 -p 9100:9100 \
  -v "$PWD/gateway.yaml:/config/gateway.yaml:ro" -v mcpgw-logs:/logs \
  -e MCP_GATEWAY_TOKENS ghcr.io/htunn/mcp-gateway:latest
```

(Set `server.host: 0.0.0.0` in the manifest for container networking.) More manifests: [SOAP](examples/sidecar-soap/gateway.yaml), [CLI over stdio](examples/sidecar-cli/gateway.yaml), [Kubernetes](examples/k8s/gateway.yaml).

### Connect an agent

Any MCP client that supports Streamable HTTP can use the URL (`http://127.0.0.1:3100/mcp`) with an `Authorization: Bearer <token>` header. For stdio clients such as Claude Desktop, use `transport: stdio` and register the command:

```json
{ "mcpServers": { "legacy-erp": { "command": "npx", "args": ["-y", "@htunn/mcp-gateway", "--config", "/etc/mcp/gateway.yaml"] } } }
```

Then validate your setup with `npx @htunn/mcp-gateway --config gateway.yaml --validate`.

### Try it without a legacy system

The repository includes a mock legacy estate (SOAP, REST, CLI and a signed approval webhook) and a ready manifest, so you can watch redaction, approval, timeouts and error sanitising work locally:

```sh
git clone https://github.com/Htunn/mcp-gateway.git && cd mcp-gateway && npm ci
npm run dev        # mock estate + gateway
npm run dev:demo   # in a second terminal: walks through every scenario
```

See [Local development](docs/local-development.md).

## How it works

Legacy systems are never exposed to agents directly. Every call enters through the gateway, runs the same pipeline, and reaches the backend only through a tool you declared. *(Diagrams render on GitHub; npm does not display Mermaid.)*

### Where it sits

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

### One tool call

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

## Documentation

| Guide | Contents |
|-------|----------|
| [API reference](docs/api.md) | SDK: `createMcpGateway`, tool definitions, policy and HTTP options, authenticators, approval hooks, error codes, Express and Fastify |
| [Configuration reference](docs/configuration.md) | Every `gateway.yaml` field and default, template slots, CLI flags and exit codes |
| [Security guide](docs/security.md) | Threat model, controls and their limits, hardening checklist |
| [Audit log](docs/audit-log.md) | Record format, hash chain, rotation, verification |
| [Local development](docs/local-development.md) | Mock legacy estate, one-command local stack, demo scenarios, end-to-end suite |
| [Deployment and operations](docs/deployment.md) | Container, Kubernetes, health and metrics, alerting, upgrades, troubleshooting |
| [Changelog](CHANGELOG.md) · [Releasing](RELEASING.md) | Release history and the release process |

## Security

* HTTP **refuses to start** without authentication (bearer, JWT or your own callback); `--insecure-no-auth` works on loopback only.
* Writes are **off** until you turn them on, and then need an approver and a durable audit file.
* Clients only ever see an error code and a fixed message; stack traces, IPs and SQL text stay in the audit record.

Read the [security guide](docs/security.md) before exposing the gateway beyond localhost. Limits to know: the audit log is tamper-*evident*, not tamper-proof; redaction cannot find PII it does not know about; the gateway cannot stop prompt injection that is part of legitimate data; and it speaks plain HTTP, so terminate TLS in front of it. Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## Compatibility

| | Supported |
|-|-----------|
| Node.js | 22 and 24 (22+ required; Node 20 is end-of-life) |
| Operating systems | Linux, macOS. The CLI adapter's process-group handling is POSIX-only; on Windows use the HTTP adapter or the container. |
| Module formats | ESM and CommonJS, with TypeScript types |
| Frameworks | Express 4/5, Fastify 5, `node:http` |
| MCP transports | Stateless Streamable HTTP and stdio. No sessions, no standalone SSE stream, no legacy HTTP+SSE. |
| Peer dependencies | `zod` 4 (required), `@opentelemetry/api` (optional) |

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md); for anything beyond a small fix please open an issue first.

```sh
npm ci
npm run lint && npm run typecheck && npm test
npm run check:package    # publint + are-the-types-wrong on the packed tarball
```

## License

[Apache-2.0](LICENSE) © Htunn Thu Thu
