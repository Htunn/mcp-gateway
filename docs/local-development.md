# Local development with the mock legacy estate

You do not need a real legacy system to try the gateway. The repository ships a mock legacy estate and a ready manifest, so you can run a complete stack on your laptop, watch the safety controls work, and use it as a base for your own manifest.

> This is for development and testing only. The mock has no real security, and the dev token is public. It lives in the repository (`examples/`) and is **not** part of the published npm package, so clone the repo to use it.

```sh
git clone https://github.com/Htunn/mcp-gateway.git && cd mcp-gateway
npm ci
npm run dev            # terminal 1: builds, starts the mock estate and the gateway
npm run dev:demo       # terminal 2: walks through every scenario with an MCP client
```

`npm run dev` prints the URLs and the dev token. Pass `-- --read-only` (`npm run dev -- --read-only`) to keep the manifest's read-only mode instead of enabling writes.

| What | Where |
|------|-------|
| Gateway (MCP, Streamable HTTP) | `http://127.0.0.1:3100/mcp` |
| Health, readiness, metrics | `http://127.0.0.1:9100/healthz`, `/readyz`, `/metrics` |
| Mock legacy estate | `http://127.0.0.1:4010` (override with `MOCK_PORT`) |
| Dev bearer token | `local-dev-token-0123456789abcdef0123456789` (insecure, local only) |
| Audit log | `./logs/dev-audit.jsonl` |

## What the mock simulates

| Backend | Behaviour | Why it is there |
|---------|-----------|-----------------|
| SOAP billing service (`POST /ws/BillingService`) | Needs `Authorization: Bearer erp-secret-token`; returns an invoice with a customer SSN and an internal cost centre | Projection and redaction; secret injection from the environment |
| SOAP fault (invoice `INV-000404`) | HTTP 500 with a Java stack trace, a database host, an IP address and an Oracle error | Error sanitising: the client must see only a code |
| REST customers (`/api/customers/C-1001`) | `GET` returns SSN, NRIC and card number; `POST .../credit-limit` changes state; `DELETE` removes the record | Redaction, writes, destructive calls |
| `GET /api/slow?ms=N` | Responds after N ms | Timeouts |
| `GET /api/redirect` | `302` to `http://169.254.169.254/...` (cloud metadata) | Redirects are never followed |
| `GET /api/big` | About 1 MB of JSON | Output truncation |
| `POST /approvals` | Verifies the gateway's HMAC signature; denies destructive calls and credit limits above 50 000, approves everything else | Human-in-the-loop with a signed webhook |
| `bin/legacy-report` | Shell program that prints a report, including an SSN-like line | CLI adapter: no shell, argument safety, text redaction |
| `GET /__admin/requests`, `POST /__admin/reset` | Request log and state reset | See exactly what the gateway sent |

## Scenarios the demo shows

`npm run dev:demo` calls these in order; each line shows what the *agent* sees.

1. SOAP invoice **projected** to id, amount and status (the SSN and cost centre never leave the gateway).
2. The same call **without** a projection: `CustomerSSN` becomes `[REDACTED]`.
3. The SOAP fault: the agent gets `ADAPTER_ERROR: The backend call failed.`; the stack trace and host appear nowhere in the response (the audit log keeps a redacted detail).
4. An XML-injection attempt (`INV-000001</InvoiceId><Admin/>`) against a deliberately permissive tool: the mock receives `&lt;Admin/&gt;`, text rather than an element (`curl http://127.0.0.1:4010/__admin/requests` shows it).
5. REST customer with `ssn`, `nric` and `creditCard` redacted.
6. A credit-limit change **approved** by the webhook, then one **denied** (limit above 50 000), then a **destructive** delete denied. The backend only changes for the approved one.
7. A redirect to a metadata address that is **not followed**, a slow backend that **times out**, and a large response that is **truncated**.
8. The CLI report with its output redacted, and a malformed argument rejected before anything runs.

Afterwards verify the audit trail and look at the intent and result records:

```sh
npx mcp-gateway audit-verify ./logs/dev-audit.jsonl --report-orphans
```

## Pieces you can use separately

* `npm run dev:mock` starts only the mock estate (`node examples/mock-legacy/server.mjs`).
* [examples/local-dev/gateway.yaml](../examples/local-dev/gateway.yaml) is a complete manifest covering SOAP, REST, write/destructive tools, a webhook approver and a CLI tool. Copy it as a starting point; replace the `${...}` environment references and the hosts.
* In code, `startMockLegacy({ port: 0 })` from `examples/mock-legacy/server.mjs` starts an isolated instance and exposes its request log, approvals and customer state, which is how the automated suite below uses it.

## The automated end-to-end suite

[test/mock-legacy.test.ts](../test/mock-legacy.test.ts) runs the real gateway (built from the same manifest) against the mock estate through the official MCP SDK client, covering projection and redaction, fault sanitising, XML injection on the wire, signed-webhook approval (approved, denied by rule, destructive), read-only mode, redirect refusal, timeouts, truncation, the CLI tool, and the audit chain. Run it with `npx vitest run test/mock-legacy.test.ts`.

## Using it with an AI client

Point any MCP client that supports Streamable HTTP at `http://127.0.0.1:3100/mcp` with the header `Authorization: Bearer local-dev-token-0123456789abcdef0123456789`. Ask it to look up `INV-000001`, read customer `C-1001`, or raise a credit limit, and watch `./logs/dev-audit.jsonl` and the mock's request log.
