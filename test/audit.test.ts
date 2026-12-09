import { appendFile, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuditInput } from "../src/core/types.js";
import { FileAuditSink } from "../src/telemetry/audit-logger.js";
import { verifyAuditChain, verifyAuditLog } from "../src/telemetry/audit-verify.js";
import { tmpDir } from "./helpers.js";

const rec = (over: Partial<AuditInput> = {}): AuditInput => ({
  phase: "result",
  traceId: "trace-1",
  toolName: "t",
  risk: "read",
  actor: "alice",
  auth: "bearer",
  status: "ok",
  policyDecisions: ["rbac:allowed"],
  argsHash: "h",
  argKeys: [],
  ...over,
});

describe("hash-chained audit log (AC-9, ADR-004, SR-13)", () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  let file: string;
  beforeEach(async () => {
    ({ dir, cleanup } = await tmpDir());
    file = join(dir, "logs", "audit.jsonl");
  });
  afterEach(() => cleanup());

  async function write(n: number, sink = new FileAuditSink(file)) {
    for (let i = 0; i < n; i++) await sink.write(rec({ traceId: `t${i}` }), { sync: i % 2 === 0 });
    await sink.close();
  }

  it("writes a verifiable chain with mode 0600", async () => {
    await write(5);
    const res = await verifyAuditLog(file);
    expect(res).toMatchObject({ ok: true, records: 5, lastSeq: 5 });
    expect(((await stat(file)).mode & 0o777).toString(8)).toBe("600");
  });

  it("detects an edited record", async () => {
    await write(4);
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    lines[1] = lines[1]!.replace('"status":"ok"', '"status":"denied"');
    await writeFile(file, `${lines.join("\n")}\n`);
    expect(await verifyAuditLog(file)).toMatchObject({ ok: false, seq: 2, reason: expect.stringContaining("hash mismatch") });
  });

  it("detects a deleted record", async () => {
    await write(4);
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    lines.splice(1, 1);
    await writeFile(file, `${lines.join("\n")}\n`);
    expect(await verifyAuditLog(file)).toMatchObject({ ok: false, reason: expect.stringContaining("sequence gap") });
  });

  it("detects reordered records", async () => {
    await write(4);
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    [lines[1], lines[2]] = [lines[2]!, lines[1]!];
    await writeFile(file, `${lines.join("\n")}\n`);
    expect((await verifyAuditLog(file)).ok).toBe(false);
  });

  it("continues the same chain after a restart", async () => {
    await write(3);
    await write(2);
    expect(await verifyAuditLog(file)).toMatchObject({ ok: true, records: 5, lastSeq: 5 });
  });

  it("drops a partial trailing line left by a crash and keeps the chain valid", async () => {
    await write(3);
    await appendFile(file, '{"schema":1,"seq":4,"partial');
    await write(1);
    expect(await verifyAuditLog(file)).toMatchObject({ ok: true, records: 4 });
  });

  it("rotates by size and the rotated files chain together", async () => {
    const sink = new FileAuditSink(file, { maxFileBytes: 1500, maxFiles: 50 });
    for (let i = 0; i < 20; i++) await sink.write(rec({ traceId: `r${i}` }), { sync: false });
    await sink.close();
    const files = Array.from({ length: 20 }, (_, i) => `${file}.${20 - i}`).concat(file);
    const existing: string[] = [];
    for (const f of files) {
      try {
        await stat(f);
        existing.push(f);
      } catch {
        // not rotated that far
      }
    }
    expect(existing.length).toBeGreaterThan(2);
    expect(await verifyAuditChain(existing)).toMatchObject({ ok: true, records: 20 });
  });

  it("reports intents with no result as orphans", async () => {
    const sink = new FileAuditSink(file);
    await sink.write(rec({ phase: "intent", status: "pending", traceId: "A" }), { sync: true });
    await sink.write(rec({ phase: "intent", status: "pending", traceId: "B" }), { sync: true });
    await sink.write(rec({ phase: "result", traceId: "A" }), { sync: true });
    await sink.close();
    expect(await verifyAuditLog(file)).toMatchObject({ ok: true, orphans: ["B"] });
  });

  it("rejects writes when the path cannot be opened and reports unhealthy", async () => {
    const sink = new FileAuditSink(join(file, "nested", "x.jsonl"));
    await writeFile(join(dir, "blocker"), "");
    const bad = new FileAuditSink(join(dir, "blocker", "x.jsonl"));
    await expect(bad.write(rec(), { sync: true })).rejects.toBeDefined();
    expect(bad.healthy()).toBe(false);
    await sink.close();
  });

  it("truncates oversized detail and args", async () => {
    const sink = new FileAuditSink(file);
    await sink.write(rec({ detail: "d".repeat(2000), args: { big: "x".repeat(20_000) } }), { sync: true });
    await sink.close();
    const line = JSON.parse((await readFile(file, "utf8")).trim());
    expect(line.detail.length).toBeLessThan(600);
    expect(line.args).toEqual({ _truncated: true });
  });
});
