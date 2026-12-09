import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertHostAllowed, hostKey } from "../src/adapters/net-guard.js";
import { RateLimiter } from "../src/auth/rate-limit.js";
import { GatewayError, toGatewayError } from "../src/core/errors.js";
import { requestApproval, webhookApprover } from "../src/policies/hitl-gate.js";
import { isRoleAllowed, needsApproval } from "../src/policies/access-guard.js";
import { emitSpan } from "../src/telemetry/otel.js";
import { Metrics } from "../src/telemetry/metrics.js";
import { verifyAuditLog } from "../src/telemetry/audit-verify.js";
import { canonicalJson } from "../src/util/canonical.js";
import { looksUnsafeRegex, replaceWithBudget } from "../src/util/safe-regex.js";
import { tmpDir } from "./helpers.js";

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
});

const approvalReq = { toolName: "t", argsHash: "h", args: { a: 1 }, actor: { id: "a", roles: [], auth: "host" as const }, risk: "write" as const, traceId: "x" };

describe("webhook approver (HITL, SR-4)", () => {
  async function approver(handler: (body: string, headers: Record<string, any>) => { status: number; body: string }) {
    const seen: Array<{ body: string; headers: Record<string, any> }> = [];
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({ body, headers: req.headers });
        const r = handler(body, req.headers);
        res.writeHead(r.status, { "content-type": "application/json" }).end(r.body);
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/approve`, seen };
  }

  it("signs the request body with HMAC-SHA256 over timestamp.body and parses the decision", async () => {
    const { url, seen } = await approver(() => ({ status: 200, body: '{"approved":true,"approver":"carol","reason":"fine"}' }));
    const decision = await webhookApprover({ url, secret: "shh" })(approvalReq);
    expect(decision).toEqual({ approved: true, approver: "carol", reason: "fine" });
    const { body, headers } = seen[0]!;
    const expected = createHmac("sha256", "shh").update(`${headers["x-mcp-timestamp"]}.${body}`).digest("hex");
    expect(headers["x-mcp-signature"]).toBe(`sha256=${expected}`);
    expect(JSON.parse(body).toolName).toBe("t");
  });

  it("treats non-200, invalid JSON and missing approval as denial", async () => {
    for (const r of [{ status: 500, body: "x" }, { status: 200, body: "not json" }, { status: 200, body: "{}" }, { status: 200, body: '{"approved":"yes"}' }]) {
      const { url } = await approver(() => r);
      expect((await webhookApprover({ url, secret: "s" })(approvalReq)).approved).toBe(false);
      server!.close();
    }
  });

  it("fails closed through requestApproval when the endpoint is unreachable", async () => {
    const hook = webhookApprover({ url: "http://127.0.0.1:1/approve", secret: "s", timeoutMs: 500 });
    await expect(requestApproval(hook, approvalReq, 2000)).rejects.toMatchObject({ code: "APPROVAL_DENIED" });
  });
});

describe("small units", () => {
  it("maps unknown errors to INTERNAL_ERROR and keeps GatewayError intact", () => {
    const g = new GatewayError("FORBIDDEN");
    expect(toGatewayError(g)).toBe(g);
    expect(toGatewayError(new TypeError("x")).code).toBe("INTERNAL_ERROR");
    expect(toGatewayError("str").detail).toBe("str");
  });

  it("evaluates roles and approval requirements", () => {
    expect(isRoleAllowed({}, { id: "a", roles: [], auth: "none" })).toBe(true);
    expect(isRoleAllowed({ allowedRoles: ["x"] }, { id: "a", roles: ["y"], auth: "none" })).toBe(false);
    expect(needsApproval({ risk: "read" })).toBe(false);
    expect(needsApproval({ risk: "write", approval: "none" })).toBe(false);
    expect(needsApproval({ risk: "write" })).toBe(true);
    expect(needsApproval({ risk: "destructive", approval: "none" })).toBe(true);
  });

  it("builds stable host keys and checks IPv6 and default ports", () => {
    expect(hostKey(new URL("https://Legacy.Internal/x"))).toBe("legacy.internal:443");
    expect(() => assertHostAllowed(new URL("http://[::1]:8080/"), ["[::1]:8080"])).not.toThrow();
    expect(() => assertHostAllowed(new URL("http://a/"), ["a:80"])).not.toThrow();
    expect(() => assertHostAllowed(new URL("file:///etc/passwd"), ["a:80"])).toThrow(GatewayError);
  });

  it("prunes idle rate-limit keys", () => {
    let t = 0;
    const rl = new RateLimiter(1, () => t);
    for (let i = 0; i < 10_001; i++) rl.take(`k${i}`);
    t = 120_000;
    expect(rl.take("fresh")).toBe(true);
  });

  it("canonicalises JSON key order and screens regex shapes", () => {
    expect(canonicalJson({ b: 1, a: { d: 1, c: 2 } })).toBe('{"a":{"c":2,"d":1},"b":1}');
    expect(looksUnsafeRegex("(a|b)+")).toBe(true);
    expect(looksUnsafeRegex("(a+){2,5}")).toBe(true);
    expect(looksUnsafeRegex("x".repeat(501))).toBe(true);
    expect(looksUnsafeRegex("^[A-Z]{2}\\d{4}$")).toBe(false);
    expect(replaceWithBudget("abc", /b/, "-")).toBe("a-c");
  });

  it("renders Prometheus text with escaped labels", () => {
    const m = new Metrics();
    m.inc("c_total", { t: 'a"b\\c\nd' });
    m.observe("h_seconds", 0.02, { tool: "x" });
    m.gauge("g", 3);
    const text = m.text();
    expect(text).toContain('c_total{t="a\\"b\\\\c\\nd"} 1');
    expect(text).toContain('h_seconds_bucket{tool="x",le="0.025"} 1');
    expect(text).toContain("g 3");
  });

  it("emits spans without throwing when @opentelemetry/api is present", async () => {
    await expect(
      emitSpan({ phase: "result", traceId: "t", toolName: "x", risk: "read", actor: "a", auth: "host", status: "error", code: "ADAPTER_ERROR", policyDecisions: [], argsHash: "h", argKeys: [], latencyMs: 1 }, Date.now()),
    ).resolves.toBeUndefined();
  });
});

describe("audit-verify edge cases", () => {
  it("rejects blank lines, junk and malformed records", async () => {
    const { dir, cleanup } = await tmpDir();
    try {
      const f = join(dir, "a.jsonl");
      await writeFile(f, "\n");
      expect(await verifyAuditLog(f)).toMatchObject({ ok: false, reason: "blank line" });
      await writeFile(f, "not json\n");
      expect(await verifyAuditLog(f)).toMatchObject({ ok: false, reason: "unparseable record" });
      await writeFile(f, '{"seq":1}\n');
      expect(await verifyAuditLog(f)).toMatchObject({ ok: false, reason: "malformed record" });
      await writeFile(f, "");
      expect(await verifyAuditLog(f)).toMatchObject({ ok: true, records: 0 });
    } finally {
      await cleanup();
    }
  });
});
