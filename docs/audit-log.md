# Audit log

Every tool call produces evidence. The log is append-only JSONL with a SHA-256 hash chain, so after-the-fact edits, deletions and reordering are detectable. It is tamper-**evident**, not tamper-proof (see [limits](#what-the-log-can-and-cannot-prove)).

## Enabling it

```yaml
policies:
  audit: { jsonlPath: ./logs/mcp-audit.jsonl, redactArgs: true }   # maxFileBytes, maxFiles optional
```

```ts
createMcpGateway(info, { audit: { jsonlPath: "./logs/mcp-audit.jsonl" } });
```

The file is created with mode `0600` (directory `0700`). **Mutating tools require a durable audit sink**; without one they are refused with `AUDIT_UNAVAILABLE`. Reads continue if auditing fails (a warning is logged, `mcp_gateway_audit_write_failures_total` increments, and `/readyz` reports not ready).

## Records

One line per record:

```json
{"schema":1,"seq":42,"ts":"2026-12-10T06:13:01.482Z","phase":"result","traceId":"4d2e611e-…","toolName":"get_invoice","risk":"read","actor":"agent","auth":"bearer","status":"ok","policyDecisions":["rbac:allowed","validation:ok","read_only:n/a"],"argsHash":"bac82b…","argKeys":["invoiceId"],"latencyMs":12.4,"prevHash":"…","hash":"…"}
```

| Field | Description |
|-------|-------------|
| `schema` | Record format version (`1`). Additive changes keep the number; a breaking change bumps it. |
| `seq`, `ts` | Monotonic sequence number and ISO 8601 UTC time. |
| `phase` | `intent` (written before a mutating call executes) or `result`. |
| `traceId` | One per call; links the intent and result. Also returned to the client in errors. |
| `toolName`, `risk` | `risk` is `unknown` when the tool does not exist. |
| `actor`, `auth` | Who called (token label or JWT `sub`) and how they authenticated. |
| `status` | `pending` (intent), `ok`, `denied` (policy refused) or `error` (backend or gateway failure). |
| `code` | [Error code](api.md#error-codes) for non-`ok` results. |
| `latencyMs` | End-to-end time inside the gateway, including the backend call. |
| `policyDecisions` | Ordered tags describing what the pipeline decided (below). |
| `argsHash`, `argKeys` | SHA-256 of the canonical JSON of the validated arguments, and the argument names. Values are **not** stored by default. |
| `args` | Only when `redactArgs: false`; redacted values, truncated beyond 8 KiB. |
| `approval` | `{ approver?, reason? }` when an approver granted the call. |
| `detail` | Internal failure detail (redacted, at most 500 characters). Never sent to the client. |
| `prevHash`, `hash` | The chain. |

`policyDecisions` tags include `rbac:allowed`, `rbac:denied`, `lookup:not_found`, `validation:ok`, `validation:failed`, `read_only:off`, `read_only:n/a`, `read_only:denied`, `approval:granted`, `approval:denied`, `approval:timeout`, `approval:no_approver`, `approval:error`, `audit:intent`, `audit:intent_failed`, `audit:no_sink`, `output:truncated`, `limit:concurrency`, plus operator overrides: `cli_allow_write`, `insecure_no_auth`, `insecure_tls` and `redaction:disabled`.

### Exactly-once evidence

| Call | Records |
|------|---------|
| Read tool, or any rejection before execution | one `result` |
| Mutating tool that executes | `intent` (fsynced, before the backend is contacted) then `result` |
| Mutating tool denied by the approver | one `result` (`denied`); no intent |

Requests rejected at the HTTP layer (401, 403, 429, 413, …) never reach the pipeline, so they are not in this log; use `mcp_gateway_http_rejected_total` and your proxy logs for those.

## Verifying

```sh
mcp-gateway audit-verify ./logs/mcp-audit.jsonl                 # exit 0 if intact, 1 with the first bad record
mcp-gateway audit-verify --report-orphans ./logs/mcp-audit.jsonl
```

Pass rotated files oldest first so continuity across files is checked:

```sh
mcp-gateway audit-verify logs/mcp-audit.jsonl.2 logs/mcp-audit.jsonl.1 logs/mcp-audit.jsonl
```

Programmatic:

```ts
import { verifyAuditLog, verifyAuditChain } from "@htunn/mcp-gateway";
const res = await verifyAuditChain(["a.jsonl.1", "a.jsonl"]);   // { ok: true, records, lastSeq, orphans } or { ok: false, seq, line, reason }
```

**Orphans** are intent records without a result: the gateway crashed (or the result write failed) after the backend call started. Reconcile them against the backend; the call may or may not have taken effect.

### Independent verification

The hash is the SHA-256 (hex) of the record's canonical JSON, with object keys sorted recursively, excluding the `hash` field. No gateway code is needed to check it:

```js
const fs = require("fs"), crypto = require("crypto");
const canon = (v) => Array.isArray(v) ? v.map(canon)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
let prev = "0".repeat(64), seq = 0;
for (const line of fs.readFileSync("audit.jsonl", "utf8").trim().split("\n")) {
  const { hash, ...rec } = JSON.parse(line);
  const ok = rec.prevHash === prev && rec.seq === ++seq
    && crypto.createHash("sha256").update(JSON.stringify(canon(rec))).digest("hex") === hash;
  if (!ok) throw new Error(`chain broken at seq ${rec.seq}`);
  prev = hash;
}
```

## Rotation and retention

The active file rotates when it would exceed `maxFileBytes` (default 100 MiB): `audit.jsonl` becomes `audit.jsonl.1`, older files shift up, and the file beyond `maxFiles` (default 10) is deleted. The chain and sequence continue across files. Retention is your decision: if your policy requires keeping records longer than `maxFiles × maxFileBytes`, ship files off-host before they rotate out.

## Durability

* The *intent* record is flushed with `fsync` before a mutating call runs; concurrent callers share one `fsync` (group commit).
* *Result* records and read-call records are flushed within about 100 ms. A crash can lose the last of these, which is what `--report-orphans` is for.
* After a crash the gateway drops a partial trailing line and continues the chain. If the last record is unreadable it moves the file aside (`*.corrupt-<time>`) and starts a new chain; treat that as an incident.
* Throughput measured on a developer laptop: about 800 mutating calls per second (about 1 600 records per second) at 16 concurrent calls.

## What the log can and cannot prove

It proves that the records present form an unbroken, unaltered sequence. It cannot prove that no *newest* records were removed (a chain has no end marker), nor that the host was not compromised before records were written. For stronger guarantees, stream the file to write-once storage or a log service, and record the latest `hash` somewhere independent on a schedule.

## Custom sinks

Implement `AuditSink` (`write(record, { sync })`, `durable`, `healthy()`, `close()`) and pass it as `audit.sink` to send records to your own store. A sink that reports `durable: true` is trusted for the fail-closed rule, so `write` must reject when the record is not safely stored.
