# API reference

The SDK is for Node.js apps that embed the gateway in-process. For the YAML sidecar, see the [configuration reference](configuration.md). Requires Node.js 22+ and `zod` 4 as a peer dependency.

```sh
npm install @htunn/mcp-gateway zod
```

The package ships ESM and CommonJS builds with TypeScript types. Entry points:

| Import | Contents |
|--------|----------|
| `@htunn/mcp-gateway` | everything below |
| `@htunn/mcp-gateway/express` | `mcpMiddleware` |
| `@htunn/mcp-gateway/fastify` | `mcpPlugin` |
| `@htunn/mcp-gateway/schemas/gateway.schema.json` | JSON Schema for `gateway.yaml` |

## `createMcpGateway(info, policy?)`

```ts
function createMcpGateway(info: { name: string; version: string }, policy?: GatewayPolicyConfig): McpGateway;
```

Creates a gateway. Register tools, then expose it over HTTP (`handler`) or stdio (`connectStdio`).

```ts
interface McpGateway {
  registerTool(def: LegacyToolDefinition): void;
  handler(opts?: HttpOptions): NodeHandler;
  connectStdio(actor?: Partial<Actor>, io?: { stdin?: Readable; stdout?: Writable }): Promise<void>;
  close(opts?: { drainMs?: number }): Promise<void>;
  readiness(): { ready: boolean; draining: boolean; auditHealthy: boolean };
  metricsText(): string;
}
```

| Method | Behaviour |
|--------|-----------|
| `registerTool` | Validates and registers a tool. Throws `ConfigError` for a bad name, missing `risk`, a non-object schema, a duplicate, or if called after the gateway started serving. |
| `handler` | Returns a plain `(req, res, parsedBody?) => Promise<void>` that serves stateless Streamable HTTP. **Throws `ConfigError` unless `authenticate` is set or `insecureNoAuth: true`.** Calling it freezes tool registration. |
| `connectStdio` | Serves MCP over stdin/stdout (or the streams you pass). The actor defaults to `{ id: "stdio", roles: [], auth: "stdio" }`; pass `roles` so role-restricted tools are visible. |
| `close` | Stops accepting requests (HTTP returns 503), waits up to `drainMs` (default 10 000) for in-flight calls, then flushes and closes the audit sink. |
| `readiness` | `ready` is false while draining or when the audit sink is failing. |
| `metricsText` | Prometheus text format; see [deployment](deployment.md#metrics). |

## Tool definitions

```ts
interface LegacyToolDefinition<TInput extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;                        // /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/
  description: string;
  risk: "read" | "write" | "destructive";   // required, no default
  inputSchema: TInput;                 // must be z.object(...); .strict() is applied for you
  allowedRoles?: string[];
  approval?: "required" | "none";      // "none" is valid only for risk "write"
  timeoutMs?: number;                  // default: policy.defaultToolTimeoutMs
  outputFields?: string[];             // allow-list projection of the response
  execute: (args: z.infer<TInput>, ctx: ExecutionContext) => Promise<unknown>;
}

interface ExecutionContext {
  traceId: string;
  actor: Actor;
  signal: AbortSignal;                 // aborts on timeout, client disconnect or shutdown
  toolName: string;
}
```

* **Risk** drives policy. `read` tools run when authenticated and allowed. `write` and `destructive` tools are refused while `readOnlyMode` is on (the default) and, when it is off, need approval and an audit *intent* record before `execute` runs.
* **Approval:** `destructive` always requires an approval hook. `write` requires one unless the tool sets `approval: "none"`.
* **Roles:** a tool without `allowedRoles` can be called by any authenticated actor. Role-restricted tools are hidden from `tools/list` for actors that lack the role.
* **Input:** unknown keys are rejected. Put `.max()` on every string; the gateway does not add a default limit for SDK tools (the YAML sidecar defaults strings to 1024 characters).
* **`execute`** may return any JSON-serialisable value, or a string (JSON, XML and text are all handled). Honour `ctx.signal` so timeouts really stop work. Throwing never leaks to the client; the message goes to the audit record only.
* **Response handling:** `outputFields` projection (any depth) → redaction → control-character strip → truncation to `maxOutputChars`. The result is returned as MCP `content` text plus `structuredContent` when the output is a JSON object that was not truncated.

## `GatewayPolicyConfig`

| Field | Default | Description |
|-------|---------|-------------|
| `readOnlyMode` | `true` | Refuse every non-`read` tool with `POLICY_READ_ONLY_VIOLATION`. |
| `maxOutputChars` | `16000` | Truncate the response and append `[TRUNCATED: apply narrower filter parameters]`. |
| `approvalTimeoutMs` | `60000` | No answer within this time is a denial. |
| `defaultToolTimeoutMs` | `15000` | Per-call limit; `ADAPTER_TIMEOUT` when exceeded. |
| `maxConcurrent` | `16` | Concurrent tool calls per process; extra calls get `RATE_LIMITED`. |
| `redaction` | enabled | `{ enabled?, jsonFields?, patterns? }`, see below. |
| `onApprovalRequired` | none | `(req: ApprovalRequest) => Promise<ApprovalDecision>`. |
| `audit` | none | `{ jsonlPath?, redactArgs?, maxFileBytes?, maxFiles?, sink? }`, see [audit log](audit-log.md). |
| `extraDecisions` | `[]` | Tags appended to every audit record's `policyDecisions`. |

Without a durable audit sink, mutating tools are refused with `AUDIT_UNAVAILABLE` even when `readOnlyMode` is `false`: configure `audit.jsonlPath` before enabling writes.

### Redaction

```ts
interface RedactionConfig {
  enabled?: boolean;                                         // default true
  jsonFields?: string[];                                     // key names, case/underscore/dash-insensitive, any depth
  patterns?: Array<{ name: string; regex: RegExp; replacement?: string }>;
}
```

Always on (unless `enabled: false`): keys `password`, `passwd`, `secret`, `token`, `apiKey`, `authorization`, `ssn`, `nric`, `creditCard`; patterns for bearer tokens, Singapore NRIC/FIN, US SSN and Luhn-valid card numbers. Your regexes are rejected at startup if they contain nested quantifiers and run under a 50 ms budget; a pattern that times out replaces the whole value with `[REDACTED]`. Replacement text defaults to `[REDACTED]`. The `Redactor` class is exported if you need the same logic elsewhere.

## `HttpOptions`

```ts
interface HttpOptions {
  path?: string;                                                 // default "/mcp"
  allowedOrigins?: string[];                                     // default []
  authenticate?: (req: IncomingMessage) => Promise<Actor | null>;
  insecureNoAuth?: boolean;                                      // local development only
  maxBodyBytes?: number;                                         // default 1 MiB
  rateLimit?: { perActorPerMinute: number };                     // default 60
}

interface Actor { id: string; roles: string[]; auth: "bearer" | "jwt" | "host" | "stdio" | "none" }
```

Every request is checked in this order: path → method (`POST` only) → `Origin` → authentication → draining → rate limit → content type (`application/json`) → body size.

| Status | Meaning |
|--------|---------|
| 400 | Invalid JSON |
| 401 | Missing or invalid credentials (`WWW-Authenticate: Bearer`) |
| 403 | `Origin` present and not in `allowedOrigins` |
| 404 / 405 | Wrong path / not `POST` (there is no `GET` stream or session endpoint) |
| 413 / 415 | Body too large / content type is not JSON |
| 429 | Per-actor rate limit, or more than 20 failed authentications per minute from one address |
| 503 | Shutting down (`close()` was called) |

A request with no `Origin` header (curl, server-side agents) is allowed; a browser-style cross-origin request is refused unless listed. Rejections at this layer never reach the policy pipeline and are not audit-logged; they are counted in `mcp_gateway_http_rejected_total`.

## Authenticators

```ts
import { bearerAuthenticator, jwtAuthenticator, parseTokenList } from "@htunn/mcp-gateway";
```

**Static bearer tokens**

```ts
bearerAuthenticator([{ label: "ci-agent", token: process.env.MCP_TOKEN!, roles: ["billing"] }]);
```

Tokens must be at least 32 bytes (generate with `openssl rand -hex 32`). Comparison is constant-time. `parseTokenList("label:token[:role1|role2],…", "ENV_NAME")` parses the same format used by the sidecar; tokens must not contain `:` or `,`.

**JWT**

```ts
jwtAuthenticator({
  issuer: "https://idp.example.com/",
  audience: "mcp-gateway",
  jwksUri: "https://idp.example.com/.well-known/jwks.json",   // RS256 / ES256
  // or: secret: process.env.JWT_SECRET (HS256, at least 32 bytes)
  rolesClaim: "roles",          // array or space-separated string; default "roles"
  clockSkewSec: 60,
});
```

`iss`, `aud`, `exp` (required), `nbf` and a non-empty `sub` are enforced; `alg: none` and algorithms outside your allow-list are rejected. JWKS must use `https` (loopback excepted) and is cached for 10 minutes. The actor id is `sub`.

**Your own** (cookie session, mTLS, existing middleware): return an `Actor` or `null`.

```ts
authenticate: async (req) => (await mySession(req))?.user ? { id: user.id, roles: user.roles, auth: "host" } : null
```

## Approval hooks

```ts
interface ApprovalRequest { toolName: string; argsHash: string; args: Record<string, unknown>; actor: Actor; risk: RiskLevel; traceId: string }
interface ApprovalDecision { approved: boolean; reason?: string; approver?: string }
```

`args` are already redacted, and the hook receives a copy. Only `approved: true` allows the call; a thrown error, malformed answer or timeout is a denial. Wire Slack, a ticket system, or the built-in signed webhook:

```ts
import { webhookApprover } from "@htunn/mcp-gateway";

createMcpGateway(info, {
  readOnlyMode: false,
  audit: { jsonlPath: "./logs/audit.jsonl" },
  onApprovalRequired: webhookApprover({ url: "https://approvals.example.com/hook", secret: process.env.APPROVER_SECRET!, timeoutMs: 30_000 }),
});
```

The webhook receives the request as JSON with headers `x-mcp-timestamp` (Unix seconds) and `x-mcp-signature: sha256=<hex>`, where the signature is `HMAC-SHA256(secret, "<timestamp>.<raw body>")`. Reject stale timestamps. It must answer HTTP 200 with `{ "approved": true|false, "reason"?, "approver"? }`; anything else is a denial. The approver host must resolve to a non-loopback, non-link-local address (or be a literal IP/`localhost`).

## Error codes

Failures are returned as MCP tool results with `isError: true`, text `CODE: message`, and `structuredContent: { code, traceId }` (plus `fields` for `INVALID_ARGUMENTS`, listing field names only, never values). Messages are fixed strings; backend details never reach the client.

| Code | When | Retry? |
|------|------|--------|
| `TOOL_NOT_FOUND` | Unknown tool | No |
| `FORBIDDEN` | Actor lacks a required role | No |
| `INVALID_ARGUMENTS` | Failed schema validation or unsafe template value | Fix the arguments |
| `POLICY_READ_ONLY_VIOLATION` | Non-`read` tool while `readOnlyMode` is on | No |
| `APPROVAL_DENIED` | Denied, no approver, error or timeout | No |
| `AUDIT_UNAVAILABLE` | Mutating call refused because the audit record could not be written | Later |
| `RATE_LIMITED` | Concurrency limit reached | After a delay |
| `ADAPTER_TIMEOUT` | Backend exceeded the timeout | Maybe |
| `ADAPTER_ERROR` | Backend failed, returned non-2xx, a redirect, or oversized output | Maybe |
| `INTERNAL_ERROR` | Unexpected gateway error | Maybe |

`GatewayError` (with `.code`) and `ConfigError` (with `.path`) are exported. Throw a `GatewayError("ADAPTER_ERROR", "internal detail")` from `execute` to control the code; the second argument goes to the audit record only.

## Mounting in a framework

**Express** (4 or 5): pass the handler directly, or use the helper.

```ts
import express from "express";
import { mcpMiddleware } from "@htunn/mcp-gateway/express";

const app = express();
app.use(express.json());                                    // optional; the handler reads the body itself if absent
app.use("/mcp", mcpMiddleware(gateway, { authenticate }));  // same as gateway.handler({ authenticate })
```

**Fastify** (5):

```ts
import { mcpPlugin } from "@htunn/mcp-gateway/fastify";
await app.register(mcpPlugin(gateway, { authenticate }));   // registers GET/POST/DELETE at opts.path; non-POST get 405
```

**`node:http`:**

```ts
import { createServer } from "node:http";
const handle = gateway.handler({ authenticate });
createServer((req, res) => void handle(req, res)).listen(3000, "127.0.0.1");
```

Use `path` in `HttpOptions` when the route differs from `/mcp`. Mount behind TLS; the gateway speaks plain HTTP.

## Building from a manifest

The YAML loader is exported so you can run sidecar-style config inside your own process:

```ts
import { loadManifest, buildGateway } from "@htunn/mcp-gateway";

const manifest = loadManifest("./gateway.yaml");                    // throws ConfigError with the offending path
const { gateway, httpOptions } = await buildGateway(manifest);      // tools registered, audit opened, auth resolved
```

`buildGateway` options: `{ env?, allowWrite?, insecureNoAuth?, insecureSkipTlsVerify? }`. `manifestJsonSchema()` returns the JSON Schema.

## Audit helpers

`FileAuditSink`, `NullAuditSink`, `verifyAuditLog(path)` and `verifyAuditChain(paths)` are documented in the [audit log guide](audit-log.md).

## Connecting a client

Any MCP client that supports Streamable HTTP can connect with the URL and an `Authorization: Bearer` header. With the official SDK:

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const client = new Client({ name: "my-agent", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:3000/mcp"), {
  requestInit: { headers: { authorization: `Bearer ${process.env.MCP_TOKEN}` } },
}));
const result = await client.callTool({ name: "get_invoice", arguments: { id: "INV-000042" } });
```

For stdio clients (for example Claude Desktop), run the sidecar with `transport: stdio`:

```json
{ "mcpServers": { "legacy-erp": { "command": "npx", "args": ["-y", "@htunn/mcp-gateway", "--config", "/etc/mcp/gateway.yaml"] } } }
```

Refer to your client's documentation for where this configuration lives.
