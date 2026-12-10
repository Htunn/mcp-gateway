import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ConfigError, createMcpGateway, FileAuditSink, type AuditSink, type LegacyToolDefinition } from "../src/index.js";
import { verifyAuditLog } from "../src/telemetry/audit-verify.js";
import { readTool, startGateway, tmpDir, type Running } from "./helpers.js";

let dir: string;
let cleanup: () => Promise<void>;
let auditPath: string;
let running: Running | undefined;

beforeEach(async () => {
  ({ dir, cleanup } = await tmpDir());
  auditPath = join(dir, "audit.jsonl");
});
afterEach(async () => {
  await running?.close();
  running = undefined;
  await cleanup();
});

async function records(): Promise<any[]> {
  const text = await readFile(auditPath, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

const writeTool = (execute: LegacyToolDefinition["execute"], over: Partial<LegacyToolDefinition> = {}): LegacyToolDefinition => ({
  name: "update_thing",
  description: "Changes a thing",
  risk: "write",
  inputSchema: z.object({ id: z.string() }),
  execute,
  ...over,
});

describe("read-only gate (AC-3)", () => {
  it("blocks a write tool by default, never runs it, and audits the denial", async () => {
    const execute = vi.fn(async () => "done");
    running = await startGateway({ tools: [writeTool(execute)], policy: { audit: { jsonlPath: auditPath } } });
    const r = await running.call("update_thing", { id: "1" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("POLICY_READ_ONLY_VIOLATION");
    expect(r.structured.code).toBe("POLICY_READ_ONLY_VIOLATION");
    expect(execute).not.toHaveBeenCalled();
    const recs = await records();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ phase: "result", status: "denied", code: "POLICY_READ_ONLY_VIOLATION", toolName: "update_thing", risk: "write", actor: "tester" });
    expect(recs[0].policyDecisions).toContain("read_only:denied");
  });

  it("lets read tools through and writes exactly one result record per call (G-3)", async () => {
    running = await startGateway({ tools: [readTool()], policy: { audit: { jsonlPath: auditPath } } });
    for (let i = 0; i < 5; i++) expect((await running.call("get_thing", { id: String(i) })).isError).toBeUndefined();
    await running.call("nope");
    await running.call("get_thing", { bad: 1 });
    const recs = await records();
    expect(recs).toHaveLength(7);
    expect(recs.every((r) => r.phase === "result")).toBe(true);
    expect(recs[0].argKeys).toEqual(["id"]);
    expect(JSON.stringify(recs)).not.toContain('"args"');
    expect(await verifyAuditLog(auditPath)).toMatchObject({ ok: true, records: 7 });
  });
});

describe("approval gate (AC-6, OQ-1)", () => {
  const policy = (over: object = {}) => ({ readOnlyMode: false, audit: { jsonlPath: auditPath }, approvalTimeoutMs: 100, ...over });

  it("runs the tool after approval and audits intent, approver and result", async () => {
    const execute = vi.fn(async () => ({ updated: true }));
    const hook = vi.fn(async (_r: unknown) => ({ approved: true, approver: "boss", reason: "ok" }));
    running = await startGateway({ tools: [writeTool(execute)], policy: policy({ onApprovalRequired: hook }) });
    const r = await running.call("update_thing", { id: "7" });
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(r.text)).toEqual({ updated: true });
    expect(execute).toHaveBeenCalledOnce();
    const req = hook.mock.calls[0]![0] as any;
    expect(req).toMatchObject({ toolName: "update_thing", args: { id: "7" }, actor: { id: "tester" }, risk: "write" });
    expect(req.argsHash).toMatch(/^[0-9a-f]{64}$/);
    const recs = await records();
    expect(recs.map((x) => x.phase)).toEqual(["intent", "result"]);
    expect(recs[0].status).toBe("pending");
    expect(recs[1].approval).toEqual({ approver: "boss", reason: "ok" });
    expect(recs[1].policyDecisions).toEqual(expect.arrayContaining(["approval:granted", "audit:intent"]));
    expect((await verifyAuditLog(auditPath)).ok).toBe(true);
  });

  it.each([
    ["denied", async () => ({ approved: false, reason: "no" })],
    ["throws", async () => { throw new Error("approver down"); }],
    ["malformed", async () => ({}) as any],
    ["times out", () => new Promise<never>(() => undefined)],
  ])("denies and never executes when the approver %s", async (_n, hook) => {
    const execute = vi.fn(async () => "x");
    running = await startGateway({ tools: [writeTool(execute)], policy: policy({ onApprovalRequired: hook }) });
    const r = await running.call("update_thing", { id: "1" });
    expect(r.text).toContain("APPROVAL_DENIED");
    expect(execute).not.toHaveBeenCalled();
    const recs = await records();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ phase: "result", status: "denied", code: "APPROVAL_DENIED" });
  });

  it("denies when no approver is configured, including for destructive tools", async () => {
    const execute = vi.fn(async () => "x");
    running = await startGateway({ tools: [writeTool(execute), writeTool(execute, { name: "drop_thing", risk: "destructive" })], policy: policy() });
    expect((await running.call("update_thing", { id: "1" })).text).toContain("APPROVAL_DENIED");
    expect((await running.call("drop_thing", { id: "1" })).text).toContain("APPROVAL_DENIED");
    expect(execute).not.toHaveBeenCalled();
    expect((await records())[0].policyDecisions).toContain("approval:no_approver");
  });

  it("allows a write tool that explicitly opts out of approval, still with an intent record", async () => {
    const execute = vi.fn(async () => "ok");
    running = await startGateway({ tools: [writeTool(execute, { approval: "none" })], policy: policy() });
    expect((await running.call("update_thing", { id: "1" })).isError).toBeUndefined();
    expect((await records()).map((r) => r.phase)).toEqual(["intent", "result"]);
  });

  it("gives the approver a copy, so it cannot change what is executed", async () => {
    const execute = vi.fn(async (a: any) => a);
    const hook = vi.fn(async (req: any) => {
      req.args.id = "tampered";
      return { approved: true };
    });
    running = await startGateway({ tools: [writeTool(execute)], policy: policy({ onApprovalRequired: hook }) });
    await running.call("update_thing", { id: "orig" });
    expect(execute.mock.calls[0]![0]).toEqual({ id: "orig" });
  });

  it("redacts sensitive arguments before showing them to the approver", async () => {
    const hook = vi.fn(async (_r: unknown) => ({ approved: false }));
    const tool = writeTool(async () => 1, { inputSchema: z.object({ id: z.string(), password: z.string() }) });
    running = await startGateway({ tools: [tool], policy: policy({ onApprovalRequired: hook }) });
    await running.call("update_thing", { id: "1", password: "hunter2" });
    expect((hook.mock.calls[0]![0] as any).args).toEqual({ id: "1", password: "[REDACTED]" });
  });
});

describe("audit fail-closed (AC-9, ADR-004)", () => {
  const failingSink = (failIntentOnly = true): AuditSink & { writes: any[] } => {
    const writes: any[] = [];
    return {
      writes,
      durable: true,
      healthy: () => false,
      close: async () => undefined,
      async write(rec) {
        writes.push(rec);
        if (!failIntentOnly || rec.phase === "intent") throw new Error("disk full");
      },
    };
  };

  it("refuses a mutating call when the intent record cannot be written", async () => {
    const sink = failingSink();
    const execute = vi.fn(async () => "x");
    running = await startGateway({ tools: [writeTool(execute, { approval: "none" })], policy: { readOnlyMode: false, audit: { sink } } });
    const r = await running.call("update_thing", { id: "1" });
    expect(r.text).toContain("AUDIT_UNAVAILABLE");
    expect(execute).not.toHaveBeenCalled();
    expect(running.gateway.readiness()).toMatchObject({ ready: false, auditHealthy: false });
  });

  it("refuses mutating calls when no durable sink is configured", async () => {
    const execute = vi.fn(async () => "x");
    running = await startGateway({ tools: [writeTool(execute, { approval: "none" })], policy: { readOnlyMode: false } });
    expect((await running.call("update_thing", { id: "1" })).text).toContain("AUDIT_UNAVAILABLE");
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps serving reads when auditing fails", async () => {
    const sink = failingSink(false);
    running = await startGateway({ tools: [readTool()], policy: { audit: { sink } } });
    const r = await running.call("get_thing", {});
    expect(r.isError).toBeUndefined();
    expect(sink.writes).toHaveLength(1);
    expect(running.gateway.metricsText()).toContain("mcp_gateway_audit_write_failures_total 1");
  });
});

describe("validation, authorization and errors (AC-13)", () => {
  it("rejects bad arguments with field names only", async () => {
    running = await startGateway({ tools: [readTool({ inputSchema: z.object({ id: z.string().regex(/^INV-\d{6}$/) }) })] });
    const wrong = await running.call("get_thing", { id: "SECRET-VALUE" });
    expect(wrong.text).toContain("INVALID_ARGUMENTS");
    expect(wrong.text).toContain("id");
    expect(wrong.text).not.toContain("SECRET-VALUE");
    const extra = await running.call("get_thing", { id: "INV-123456", admin: true });
    expect(extra.structured.fields).toEqual(["admin"]);
  });

  it("returns only a code and a generic message for backend failures", async () => {
    const boom = readTool({
      execute: async () => {
        throw new Error("ORA-00942: table X does not exist at 10.20.30.40:1521\n    at Object.<anonymous> (/srv/app/db.js:12:5)");
      },
    });
    running = await startGateway({ tools: [boom], policy: { audit: { jsonlPath: auditPath } } });
    const r = await running.call("get_thing", {});
    expect(r.text).toBe("ADAPTER_ERROR: The backend call failed.");
    for (const leak of ["ORA-", "10.20.30.40", "db.js", "Error:"]) expect(JSON.stringify(r.raw)).not.toContain(leak);
    expect((await records())[0].detail).toContain("ORA-00942");
  });

  it("reports unknown tools and forbidden tools", async () => {
    running = await startGateway({ tools: [readTool({ name: "admin_only", allowedRoles: ["admin"] })], roles: ["user"] });
    expect((await running.call("missing")).structured.code).toBe("TOOL_NOT_FOUND");
    expect((await running.call("admin_only")).structured.code).toBe("FORBIDDEN");
  });

  it("only lists tools the actor may call, with risk annotations and a strict schema", async () => {
    running = await startGateway({
      tools: [readTool({ name: "a_read" }), readTool({ name: "admin_only", allowedRoles: ["admin"] }), writeTool(async () => 1, { name: "d_drop", risk: "destructive" })],
      roles: ["user"],
    });
    const { body } = await running.rpc("tools/list");
    const tools = body.result.tools;
    expect(tools.map((t: any) => t.name).sort()).toEqual(["a_read", "d_drop"]);
    expect(tools.find((t: any) => t.name === "a_read").annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.find((t: any) => t.name === "d_drop").annotations.destructiveHint).toBe(true);
    expect(tools[0].inputSchema).toMatchObject({ type: "object", additionalProperties: false });
  });

  it("times out a slow backend and aborts its signal", async () => {
    let aborted = false;
    const slow = readTool({
      timeoutMs: 80,
      execute: (_a, ctx) =>
        new Promise((_r, rej) => {
          ctx.signal.addEventListener("abort", () => {
            aborted = true;
            rej(new Error("x"));
          });
        }),
    });
    running = await startGateway({ tools: [slow] });
    expect((await running.call("get_thing", {})).structured.code).toBe("ADAPTER_TIMEOUT");
    expect(aborted).toBe(true);
  });

  it("limits concurrent calls", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    running = await startGateway({ tools: [readTool({ execute: async () => (await gate, "ok") })], policy: { maxConcurrent: 1 } });
    const first = running.call("get_thing", {});
    await new Promise((r) => setTimeout(r, 50));
    expect((await running.call("get_thing", {})).structured.code).toBe("RATE_LIMITED");
    release();
    expect((await first).isError).toBeUndefined();
  });
});

describe("response protection (AC-4, AC-5)", () => {
  it("masks configured fields and truncates long output", async () => {
    const tool = readTool({
      execute: async () => ({ name: "A", ssn: "123-45-6789", notes: "y".repeat(500) }),
    });
    running = await startGateway({ tools: [tool], policy: { redaction: { jsonFields: ["ssn"] }, maxOutputChars: 120 } });
    const r = await running.call("get_thing", {});
    expect(r.text).toContain('"ssn":"[REDACTED]"');
    expect(r.text).not.toContain("123-45");
    expect(r.text.endsWith("[TRUNCATED: apply narrower filter parameters]")).toBe(true);
  });

  it("stores redacted arguments only when redactArgs is false", async () => {
    const tool = readTool({ inputSchema: z.object({ id: z.string(), apiKey: z.string() }) });
    running = await startGateway({ tools: [tool], policy: { audit: { jsonlPath: auditPath, redactArgs: false } } });
    await running.call("get_thing", { id: "1", apiKey: "sk-123" });
    const text = await readFile(auditPath, "utf8");
    expect(text).not.toContain("sk-123");
    expect(JSON.parse(text.trim()).args).toEqual({ id: "1", apiKey: "[REDACTED]" });
  });
});

describe("registration rules", () => {
  const gw = () => createMcpGateway({ name: "t", version: "1" });
  it("validates definitions", () => {
    expect(() => gw().registerTool(readTool({ name: "bad name" }))).toThrow(ConfigError);
    expect(() => gw().registerTool(readTool({ risk: undefined as never }))).toThrow(ConfigError);
    expect(() => gw().registerTool(writeTool(async () => 1, { risk: "destructive", approval: "none" }))).toThrow(ConfigError);
    expect(() => gw().registerTool(readTool({ inputSchema: z.string() as never }))).toThrow(ConfigError);
    expect(() => gw().registerTool(readTool({ outputFields: [""] }))).toThrow(ConfigError);
    const g = gw();
    g.registerTool(readTool());
    expect(() => g.registerTool(readTool())).toThrow(/duplicate/);
  });

  it("freezes registration once serving starts", () => {
    const g = gw();
    g.handler({ insecureNoAuth: true });
    expect(() => g.registerTool(readTool())).toThrow(/before the first request/);
  });

  it("applies .strict() to the schema it is given", async () => {
    running = await startGateway({ tools: [readTool()] });
    expect((await running.call("get_thing", { extra: 1 })).structured.code).toBe("INVALID_ARGUMENTS");
  });
});

describe("metrics and readiness", () => {
  it("exposes call counters and a duration histogram", async () => {
    running = await startGateway({ tools: [readTool()] });
    await running.call("get_thing", {});
    await running.call("nope");
    const text = running.gateway.metricsText();
    expect(text).toContain('mcp_gateway_calls_total{risk="read",status="ok",tool="get_thing"} 1');
    expect(text).toContain('tool="unknown"');
    expect(text).toContain("mcp_gateway_call_duration_seconds_bucket");
    expect(text).toContain('mcp_gateway_policy_denials_total{code="TOOL_NOT_FOUND"} 1');
    expect(running.gateway.readiness()).toEqual({ ready: true, draining: false, auditHealthy: true });
  });
});

describe("audit sink wiring", () => {
  it("uses FileAuditSink for jsonlPath and the chain verifies", async () => {
    const sink = new FileAuditSink(auditPath);
    running = await startGateway({ tools: [readTool()], policy: { audit: { sink } } });
    await running.call("get_thing", {});
    expect(await verifyAuditLog(auditPath)).toMatchObject({ ok: true, records: 1 });
  });
});

describe("typed registration", () => {
  it("infers execute arguments from the input schema (compile-time check)", async () => {
    const gw = createMcpGateway({ name: "t", version: "1" });
    gw.registerTool({
      name: "typed",
      description: "d",
      risk: "read",
      inputSchema: z.object({ id: z.string(), n: z.number().optional() }),
      execute: async ({ id, n }) => {
        const s: string = id;
        const m: number | undefined = n;
        return { s, m };
      },
    });
    expect(gw.readiness().ready).toBe(true);
  });
});
