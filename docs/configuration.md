# Configuration reference (`gateway.yaml`)

The sidecar turns a YAML manifest into governed MCP tools backed by HTTP/SOAP or CLI adapters, with no code. Run it with:

```sh
npx @htunn/mcp-gateway --config gateway.yaml
```

For editor validation and completion, add this as the first line (VS Code with the YAML extension):

```yaml
# yaml-language-server: $schema=node_modules/@htunn/mcp-gateway/schemas/gateway.schema.json
```

The manifest is **trusted input**: it chooses which URLs and programs the gateway may call. Keep it under change control and make it unreadable to other users (mode `0640` or stricter; the gateway warns otherwise). Unknown keys are errors, the file is limited to 256 KiB, and YAML anchors are capped at 100 aliases.

## Complete example

```yaml
version: "1.0"
server:
  name: erp-legacy-gateway
  version: 0.1.0
  transport: http
  host: 127.0.0.1
  port: 3100
  allowedOrigins: []
  auth: { type: bearer, tokensEnv: MCP_GATEWAY_TOKENS }
policies:
  readOnlyMode: true
  maxOutputChars: 12000
  redaction: { enabled: true, jsonFields: [ssn, nric] }
  audit: { jsonlPath: ./logs/mcp-audit.jsonl, redactArgs: true }
tools:
  - name: get_customer_invoice
    description: Fetch invoice details from the legacy billing SOAP service
    risk: read
    allowedRoles: [billing-reader]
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

More: [SOAP over HTTP](../examples/sidecar-soap/gateway.yaml), [CLI over stdio](../examples/sidecar-cli/gateway.yaml), [Kubernetes](../examples/k8s/gateway.yaml).

## Environment variables

`${NAME}` is replaced from the process environment when the file is loaded. A missing or empty variable is a configuration error that names the variable (never its value). Interpolation is not applied to `inputSchema`, `bodyTemplate`, `description`, `pattern` or `regex`, so `${...}` can appear there literally. Put secrets in the environment, never in the file.

## `version`

Must be `"1.0"`.

## `server`

| Key | Default | Description |
|-----|---------|-------------|
| `name`, `version` | required | Reported to MCP clients. |
| `transport` | required | `stdio` or `http`. |
| `host` | `127.0.0.1` | Bind address (http). Use `0.0.0.0` only behind your TLS and network controls (for example inside a container). |
| `port` | `3100` | `0` picks a free port. |
| `path` | `/mcp` | MCP endpoint path. |
| `allowedOrigins` | `[]` | Browser origins allowed to call the endpoint. Requests without an `Origin` header are always allowed. |
| `auth` | none | Required for `http`; see below. |
| `healthPort` / `healthHost` | `9100` / `127.0.0.1` | Health and metrics listener. `healthPort: 0` disables it. |
| `stdioRoles` | `[]` | Roles granted to the local stdio client, for role-restricted tools. |
| `maxBodyBytes` | `1048576` | Request body limit (1 KiB to 16 MiB). |
| `rateLimitPerMinute` | `60` | Per authenticated actor. |
| `drainMs` | `10000` | Time allowed for in-flight calls after SIGTERM. |

### `server.auth`

The HTTP transport **refuses to start** without authentication.

```yaml
auth: { type: bearer, tokensEnv: MCP_GATEWAY_TOKENS }   # env value: "label:token[:role1|role2],label2:token2"
```

Each token must be at least 32 bytes (`openssl rand -hex 32`) and must not contain `:` or `,`. The label becomes the actor id in the audit log.

```yaml
auth:
  type: jwt
  issuer: https://idp.example.com/
  audience: mcp-gateway
  jwksUri: https://idp.example.com/.well-known/jwks.json   # RS256 / ES256
  # secretEnv: JWT_SECRET                                  # HS256, at least 32 bytes
  algorithms: [RS256]                                      # optional allow-list
  rolesClaim: roles
```

`{ type: none }` (or omitting `auth`) is accepted only with the `--insecure-no-auth` flag **and** a loopback `host`.

## `policies`

| Key | Default | Description |
|-----|---------|-------------|
| `readOnlyMode` | `true` | Refuse every `write` and `destructive` tool. `--allow-write` overrides this and is recorded in the audit log. |
| `maxOutputChars` | `16000` | 100 to 1 000 000. |
| `approvalTimeoutMs` | `60000` | |
| `defaultToolTimeoutMs` | `15000` | 100 ms to 300 s. |
| `maxConcurrent` | `16` | |
| `redaction.enabled` | `true` | |
| `redaction.jsonFields` | `[]` | Extra key names to mask (added to the built-ins listed in the [API reference](api.md#redaction)). |
| `redaction.patterns` | `[]` | `{ name, regex, replacement?, flags? }` (flags: `i m s u`). Nested quantifiers are rejected. |
| `audit.jsonlPath` | none | Audit file. **Required for mutating tools.** |
| `audit.redactArgs` | `true` | Store only an argument hash and key names. |
| `audit.maxFileBytes` / `maxFiles` | 100 MiB / 10 | Rotation. |
| `approval` | none | `{ type: webhook, url, secretEnv, timeoutMs? }`: signed webhook approver, see the [API reference](api.md#approval-hooks). |

Write and destructive tools need three things to run: `readOnlyMode: false` (or `--allow-write`), a durable audit file, and an approver (`policies.approval`), unless a `write` tool sets `approval: none`.

## `tools[]`

| Key | Description |
|-----|-------------|
| `name` | `^[a-zA-Z][a-zA-Z0-9_]{0,63}$`, unique. |
| `description` | Shown to the model. Keep it factual: it is prompt text. |
| `risk` | `read`, `write` or `destructive`. **Required**, no default. |
| `allowedRoles` | Optional. Without it any authenticated actor may call the tool. |
| `approval` | `required` or `none`; `none` only for `write`. |
| `timeoutMs` | Per-tool timeout (100 ms to 300 s). |
| `inputSchema` | Map of argument name to property schema (below). Unknown arguments are rejected. |
| `outputFields` | Optional allow-list: only these keys (at any depth) are returned. Strongly recommended for sensitive tools. |
| `adapter` | `http` or `cli` (below). |

### Input properties

| Key | Applies to | Notes |
|-----|-----------|-------|
| `type` | all | `string`, `integer`, `number`, `boolean`, `enum`, `array`, `object` |
| `required` | all | Arguments are optional unless `required: true`. |
| `description` | all | |
| `pattern` | string | Regular expression; nested quantifiers are rejected. |
| `minLength`, `maxLength` | string | Strings default to `maxLength: 1024`. |
| `minimum`, `maximum` | integer, number | |
| `enum` | enum | List of allowed strings or numbers. |
| `items`, `maxItems` | array | `items` required; default `maxItems` 100. |
| `properties` | object | Required for `object`. |
| `allowLeadingDash` | CLI slots | See below. |

Always constrain identifiers with a tight `pattern`, for example `^INV-[0-9]{6}$`. It is your first defence for the legacy system.

### HTTP adapter

| Key | Description |
|-----|-------------|
| `method` | `GET`, `POST`, `PUT`, `PATCH`, `DELETE` |
| `url` | Scheme, host and port must be literal. `{{slot}}` is allowed in the path and query and is percent-encoded. |
| `allowedHosts` | **Required.** Exact `host:port` entries; the URL's host must be listed. |
| `headers` | Static headers; use `${ENV}` for secrets. Arguments can never set headers. |
| `bodyTemplate` | Template text with `{{slot}}`s. |
| `bodyEncoding` | `xml`, `json`, `form` or `none`. Selects how slot values are escaped. Inferred from the template (`<` → xml, `{` or `[` → json, otherwise form) when omitted. |
| `timeoutMs` | Overrides the tool and default timeout. |

Guarantees: redirects are not followed (3xx is `ADAPTER_ERROR`); responses over 5 MiB abort; TLS certificates are verified; non-2xx is `ADAPTER_ERROR`; the destination address is checked at connect time and loopback, link-local (cloud metadata), CGNAT and multicast addresses are blocked unless the allow-listed host is that literal IP or `localhost`. Private ranges such as `10.0.0.0/8` are allowed because the host must already be allow-listed.

**Template slots.** Every `{{name}}` must be declared in `inputSchema`. Values are escaped for their context: XML-escaped in `xml` bodies, built structurally in `json` bodies (a whole-slot string like `"{{id}}"` keeps numbers and booleans typed), URL-encoded in `form` bodies and URLs. Values containing control characters are rejected, and `.` or `..` is rejected in paths.

### CLI adapter

```yaml
adapter:
  type: cli
  command: /opt/legacy/bin/report      # absolute path; never searched via PATH, never run through a shell
  args: ["--month", "{{month}}"]       # argv templates: each element is passed as exactly one argument
  env: [PATH]                          # environment variables passed through (default: PATH only)
  cwd: /opt/legacy
  timeoutMs: 15000
```

Guarantees: `shell: false`; one rendered argv element per template (a value cannot become a second argument); a value that would put a leading `-` at the start of an element that does not itself start with `-` is rejected unless the property sets `allowLeadingDash: true`; output over 1 MiB per stream aborts; on timeout, abort or overflow the whole process group is killed. A non-zero exit is `ADAPTER_ERROR` and stderr stays in the audit record. POSIX only.

## Command line

```
mcp-gateway --config <file> [options]
mcp-gateway audit-verify <audit.jsonl...> [--report-orphans]
```

| Option | Description |
|--------|-------------|
| `-c, --config <file>` | Manifest (required). |
| `--validate` | Load and validate, then exit. Use it in CI. |
| `--allow-write` | Turn read-only mode off (recorded as `cli_allow_write`). |
| `--insecure-no-auth` | Allow http without authentication, loopback only (recorded as `insecure_no_auth`). |
| `--insecure-skip-tls-verify` | Skip backend TLS verification (recorded as `insecure_tls`). |
| `--log-level <level>` | `debug`, `info`, `warn`, `error` (default `info`). Logs are JSON on stderr. |
| `-h, --help`, `-v, --version` | |

| Exit code | Meaning |
|-----------|---------|
| `0` | Success, or clean shutdown after SIGTERM/SIGINT |
| `1` | Runtime failure (for example the port is taken, or `audit-verify` found tampering) |
| `2` | Configuration or usage error; the message names the offending path and never echoes secret values |

Configuration changes require a restart (there is no hot reload).
