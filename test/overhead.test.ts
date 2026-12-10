import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { runPipeline, type PipelineDeps } from "../src/core/pipeline.js";
import { Metrics } from "../src/telemetry/metrics.js";
import { FileAuditSink } from "../src/telemetry/audit-logger.js";
import { Redactor } from "../src/policies/pii-redactor.js";
import { tmpDir } from "./helpers.js";

// NFR-1: gateway overhead per call (stages 1-3, 7-8; 1 KiB args; 16 KiB response; backend stubbed).
const response = JSON.stringify({ rows: Array.from({ length: 120 }, (_, i) => ({ id: i, name: `customer ${i}`, ssn: "123-45-6789", note: "x".repeat(60) })) }).slice(0, 16_000);
const filler = "a".repeat(1000);

// Strict NFR-1 budgets run only with PERF=1 (npm run bench); the default suite uses 10x guards.
const STRICT = process.env.PERF === "1";

let cleanup: () => Promise<void>;
let sink: FileAuditSink;
let deps: PipelineDeps;

beforeAll(async () => {
  const t = await tmpDir();
  cleanup = t.cleanup;
  sink = new FileAuditSink(join(t.dir, "audit.jsonl"));
  const schema = z.object({ q: z.string().max(2000) }).strict();
  deps = {
    tools: new Map([["search", { def: { name: "search", description: "d", risk: "read", inputSchema: schema, execute: async () => response }, schema }]]),
    audit: sink,
    redactor: new Redactor({ jsonFields: ["ssn"] }),
    metrics: new Metrics(),
    inflight: { count: 0 },
    policy: {
      readOnlyMode: true,
      maxOutputChars: 16_000,
      approvalTimeoutMs: 1000,
      defaultToolTimeoutMs: 15_000,
      maxConcurrent: 16,
      redactArgs: true,
      failClosedForWrites: true,
      extraDecisions: [],
      onApprovalRequired: undefined,
    },
  };
});
afterAll(async () => {
  await sink.close();
  await cleanup();
});

const call = () =>
  runPipeline(deps, { toolName: "search", rawArgs: { q: filler }, actor: { id: "a", roles: [], auth: "host" }, traceId: "t", signal: new AbortController().signal });

describe("gateway overhead (NFR-1, SM-4)", () => {
  it("adds at most 10 ms p95 and 25 ms p99 per call", async () => {
    for (let i = 0; i < 200; i++) await call(); // warm-up
    const samples: number[] = [];
    for (let i = 0; i < 1500; i++) {
      const t = performance.now();
      const out = await call();
      samples.push(performance.now() - t);
      if (i === 0) expect(out.isError).toBe(false);
    }
    samples.sort((a, b) => a - b);
    const p = (q: number) => samples[Math.floor(samples.length * q)]!;
    console.info(`pipeline overhead p50=${p(0.5).toFixed(3)}ms p95=${p(0.95).toFixed(3)}ms p99=${p(0.99).toFixed(3)}ms`);
    expect(p(0.95)).toBeLessThanOrEqual(STRICT ? 10 : 100);
    expect(p(0.99)).toBeLessThanOrEqual(STRICT ? 25 : 250);
  }, 60_000);
});
