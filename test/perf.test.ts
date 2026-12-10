import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { runPipeline, type PipelineDeps } from "../src/core/pipeline.js";
import { Metrics } from "../src/telemetry/metrics.js";
import { FileAuditSink } from "../src/telemetry/audit-logger.js";
import { verifyAuditLog } from "../src/telemetry/audit-verify.js";
import { Redactor } from "../src/policies/pii-redactor.js";
import { tmpDir } from "./helpers.js";

// Strict NFR budgets are machine-dependent, so they run only with PERF=1 (npm run bench).
// The default suite keeps loose guards that still catch order-of-magnitude regressions.
const STRICT = process.env.PERF === "1";

let cleanup: () => Promise<void>;
let sink: FileAuditSink;
let deps: PipelineDeps;
let auditFile: string;

beforeAll(async () => {
  const t = await tmpDir();
  cleanup = t.cleanup;
  auditFile = join(t.dir, "audit.jsonl");
  sink = new FileAuditSink(auditFile);
  const schema = z.object({ q: z.string() }).strict();
  deps = {
    tools: new Map([
      ["read", { def: { name: "read", description: "d", risk: "read", inputSchema: schema, execute: async () => ({ ok: true }) }, schema }],
      ["write", { def: { name: "write", description: "d", risk: "write", approval: "none", inputSchema: schema, execute: async () => ({ ok: true }) }, schema }],
    ]),
    audit: sink,
    redactor: new Redactor(),
    metrics: new Metrics(),
    inflight: { count: 0 },
    policy: { readOnlyMode: false, maxOutputChars: 16_000, approvalTimeoutMs: 1000, defaultToolTimeoutMs: 15_000, maxConcurrent: 16, redactArgs: true, failClosedForWrites: true, extraDecisions: [], onApprovalRequired: undefined },
  };
});
afterAll(async () => {
  await sink.close();
  await cleanup();
});

const call = (toolName: string) => runPipeline(deps, { toolName, rawArgs: { q: "x" }, actor: { id: "a", roles: [], auth: "host" }, traceId: "t", signal: new AbortController().signal });

describe("resource bounds (NFR-3, NFR-4)", () => {
  it("sustains at least 500 mutating calls per second, each with an fsynced intent record, at the default concurrency (NFR-4)", async () => {
    const n = 2000;
    const started = performance.now();
    const results = await Promise.all(Array.from({ length: 16 }, async () => {
      for (let i = 0; i < n / 16; i++) expect((await call("write")).isError).toBe(false);
    }));
    expect(results).toHaveLength(16);
    const perSec = (n / (performance.now() - started)) * 1000;
    console.info(`mutating calls/s (16 concurrent): ${perSec.toFixed(0)}`);
    expect(perSec).toBeGreaterThanOrEqual(STRICT ? 500 : 25);
  }, 60_000);

  it("keeps every acknowledged mutating call's intent record on disk, in order, with a valid chain (NFR-6)", async () => {
    const before = (await verifyAuditLog(auditFile)) as { records: number };
    for (let round = 0; round < 3; round++) await Promise.all(Array.from({ length: 16 }, () => call("write")));
    const after = await verifyAuditLog(auditFile);
    expect(after).toMatchObject({ ok: true });
    expect((after as { records: number }).records - before.records).toBe(96);
  });

  it("does not grow memory by more than 50 MB over 10,000 calls (NFR-3)", async () => {
    for (let i = 0; i < 500; i++) await call("read");
    globalThis.gc?.();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 10_000; i++) await call("read");
    globalThis.gc?.();
    const growthMb = (process.memoryUsage().heapUsed - before) / 1024 / 1024;
    console.info(`heap growth over 10k calls: ${growthMb.toFixed(1)} MB`);
    expect(growthMb).toBeLessThan(50);
    expect(deps.inflight.count).toBe(0);
  }, 60_000);
});
