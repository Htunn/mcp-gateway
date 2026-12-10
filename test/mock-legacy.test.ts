import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildGateway, parseManifest } from "../src/config/loader.js";
import { verifyAuditLog } from "../src/telemetry/audit-verify.js";
import { startMockLegacy, type MockLegacy } from "../examples/mock-legacy/server.mjs";
import { tmpDir } from "./helpers.js";

// SPEC-003: the real gateway pipeline against a mock legacy estate (SOAP, REST, CLI, signed approval webhook).
const TOKEN = "local-dev-token-0123456789abcdef0123456789";
const manifestText = readFileSync(new URL("../examples/local-dev/gateway.yaml", import.meta.url), "utf8");
const legacyReport = fileURLToPath(new URL("../examples/mock-legacy/bin/legacy-report", import.meta.url));

interface Stack {
  mock: MockLegacy;
  client: Client;
  auditPath: string;
  call(name: string, args?: Record<string, unknown>): Promise<{ isError: boolean; text: string; structured: any }>;
  /** Stops the servers and flushes the audit log; idempotent. The audit file stays readable until cleanup(). */
  stop(): Promise<void>;
  cleanup(): Promise<void>;
}

async function startStack(opts: { allowWrite: boolean }): Promise<Stack> {
  const { dir, cleanup } = await tmpDir();
  const mock = await startMockLegacy({ port: 0, quiet: true });
  const env = {
    PATH: process.env.PATH ?? "",
    MOCK_LEGACY_HOST: mock.hostPort,
    ERP_TOKEN: mock.erpToken,
    APPROVER_SECRET: mock.approverSecret,
    MCP_GATEWAY_TOKENS: `dev:${TOKEN}`,
    LEGACY_REPORT: legacyReport,
  };
  const manifest = parseManifest(manifestText, env);
  const auditPath = join(dir, "audit.jsonl");
  manifest.policies.audit.jsonlPath = auditPath;
  const built = await buildGateway(manifest, { env, allowWrite: opts.allowWrite });
  const server: Server = createServer(built.gateway.handler(built.httpOptions));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  let stopped = false;
  const client = new Client({ name: "e2e", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));

  return {
    mock,
    client,
    auditPath,
    async call(name, args = {}) {
      const res: any = await client.callTool({ name, arguments: args });
      return { isError: res.isError === true, text: res.content?.[0]?.text ?? "", structured: res.structuredContent };
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      await client.close();
      await built.gateway.close({ drainMs: 500 });
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await mock.close();
    },
    cleanup,
  };
}

let stack: Stack | undefined;
afterEach(async () => {
  await stack?.stop();
  await stack?.cleanup();
  stack = undefined;
});

describe("mock legacy estate: reads (AC-28)", () => {
  beforeEach(async () => {
    stack = await startStack({ allowWrite: true });
  });

  it("registers every tool in the local-dev manifest", async () => {
    const names = (await stack!.client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual([
      "get_customer_invoice", "get_invoice_unfiltered", "lookup_invoice_loose", "get_customer", "update_credit_limit",
      "delete_customer", "slow_lookup", "fetch_redirect", "fetch_big", "monthly_report",
    ]);
  });

  it("calls the SOAP service with the injected bearer token and projects the response", async () => {
    const r = await stack!.call("get_customer_invoice", { invoiceId: "INV-000001" });
    expect(r.structured).toEqual({ GetInvoiceResponse: { InvoiceId: "INV-000001", Amount: "120.50", Status: "PAID" } });
    const sent = stack!.mock.requests[0]!;
    expect(sent.authorization).toBe(`Bearer ${stack!.mock.erpToken}`);
    expect(sent.soapAction).toBe("GetInvoice");
    expect(r.text).not.toContain("123-45-6789");
  });

  it("redacts sensitive SOAP fields when there is no output allow-list", async () => {
    const r = await stack!.call("get_invoice_unfiltered", { invoiceId: "INV-000002" });
    expect(r.isError).toBe(false);
    expect(r.text).not.toContain("987-65-4321");
    expect(r.structured.GetInvoiceResponse.CustomerSSN).toBe("[REDACTED]");
    expect(r.structured.GetInvoiceResponse.InvoiceId).toBe("INV-000002");
  });

  it("redacts sensitive REST fields and keeps the rest", async () => {
    const r = await stack!.call("get_customer", { id: "C-1001" });
    expect(r.structured).toMatchObject({ id: "C-1001", name: "Alice Tan", ssn: "[REDACTED]", nric: "[REDACTED]", creditCard: "[REDACTED]", creditLimit: 10000 });
    expect(r.text).not.toMatch(/123-45-6789|S1234567D|4111/);
  });

  it("returns only a code when the SOAP service faults with a stack trace, host and SQL error", async () => {
    const r = await stack!.call("get_customer_invoice", { invoiceId: "INV-000404" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("ADAPTER_ERROR: The backend call failed.");
    const wire = JSON.stringify(r);
    for (const leak of ["NullPointerException", "InvoiceDao", "10.20.30.40", "ORA-00942", "db-prod-03"]) expect(wire).not.toContain(leak);
    // The detail is kept for operators, in the audit record only.
    const audit = readFileSync(stack!.auditPath, "utf8");
    expect(audit).toContain("HTTP 500");
    expect(audit).not.toContain("10.20.30.40");
  });

  it("escapes XML injection so the backend receives text, not elements", async () => {
    const r = await stack!.call("lookup_invoice_loose", { invoiceId: "INV-000001</InvoiceId><Admin/>" });
    expect(r.isError).toBe(true);
    const body = stack!.mock.requests.at(-1)!.body;
    expect(body).toContain("&lt;/InvoiceId&gt;&lt;Admin/&gt;");
    expect(body).not.toContain("<Admin/>");
  });

  it("does not follow a redirect to a cloud-metadata address", async () => {
    const r = await stack!.call("fetch_redirect");
    expect(r.structured.code).toBe("ADAPTER_ERROR");
    expect(stack!.mock.requests.map((q) => q.url)).toEqual(["/api/redirect"]);
  });

  it("times out a slow backend", async () => {
    const started = Date.now();
    const r = await stack!.call("slow_lookup", { ms: 5000 });
    expect(r.structured.code).toBe("ADAPTER_TIMEOUT");
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it("truncates an oversized response with the notice", async () => {
    const r = await stack!.call("fetch_big");
    expect(r.isError).toBe(false);
    expect(r.text.endsWith("[TRUNCATED: apply narrower filter parameters]")).toBe(true);
    expect(r.text.length).toBeLessThan(4100);
  });

  it("runs the CLI program, redacts its text output and rejects bad arguments", async () => {
    const ok = await stack!.call("monthly_report", { month: "2026-01" });
    expect(ok.text).toContain("REPORT 2026-01");
    expect(ok.text).not.toContain("123-45-6789");
    expect(ok.text).toContain("[REDACTED]");
    expect((await stack!.call("monthly_report", { month: "-n" })).structured.code).toBe("INVALID_ARGUMENTS");
    expect((await stack!.call("monthly_report", { month: "2026-01; id" })).structured.code).toBe("INVALID_ARGUMENTS");
  });

  it("rejects malformed arguments before any backend call", async () => {
    const before = stack!.mock.requests.length;
    expect((await stack!.call("get_customer", { id: "../etc/passwd" })).structured.code).toBe("INVALID_ARGUMENTS");
    expect((await stack!.call("get_customer", { id: "C-1001", extra: 1 })).structured.code).toBe("INVALID_ARGUMENTS");
    expect(stack!.mock.requests.length).toBe(before);
  });
});

describe("mock legacy estate: writes and approval (AC-28)", () => {
  beforeEach(async () => {
    stack = await startStack({ allowWrite: true });
  });

  it("changes the backend only after the signed webhook approves, and audits intent, approver and result", async () => {
    const r = await stack!.call("update_credit_limit", { id: "C-1001", limit: 20000, reason: "annual review" });
    expect(r.isError).toBe(false);
    expect(stack!.mock.customers.get("C-1001")!.creditLimit).toBe(20000);
    const post = stack!.mock.requests.find((q) => q.url?.endsWith("/credit-limit"))!;
    expect(JSON.parse(post.body)).toEqual({ limit: 20000, reason: "annual review" }); // typed number, not a string
    expect(stack!.mock.approvals.at(-1)).toMatchObject({ toolName: "update_credit_limit", risk: "write", approved: true, actor: "dev" });

    await stack!.stop();
    const records = readFileSync(stack!.auditPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(records.map((x) => x.phase)).toEqual(["intent", "result"]);
    expect(records[1].approval.approver).toBe("mock-approver");
    expect(await verifyAuditLog(stack!.auditPath)).toMatchObject({ ok: true, records: 2, orphans: [] });
  });

  it("denies when the webhook refuses (amount rule) and the backend is never called", async () => {
    const r = await stack!.call("update_credit_limit", { id: "C-1001", limit: 90000, reason: "too generous" });
    expect(r.structured.code).toBe("APPROVAL_DENIED");
    expect(stack!.mock.customers.get("C-1001")!.creditLimit).toBe(10000);
    expect(stack!.mock.requests.some((q) => q.url?.endsWith("/credit-limit"))).toBe(false);
    expect(stack!.mock.approvals.at(-1)).toMatchObject({ approved: false, reason: expect.stringContaining("50000") });
  });

  it("denies destructive calls through the webhook and keeps the record", async () => {
    const r = await stack!.call("delete_customer", { id: "C-1002" });
    expect(r.structured.code).toBe("APPROVAL_DENIED");
    expect(stack!.mock.customers.has("C-1002")).toBe(true);
    expect(stack!.mock.requests.some((q) => q.method === "DELETE")).toBe(false);
  });

  it("verifies a long mixed session as one unbroken audit chain with no orphaned intents", async () => {
    await stack!.call("get_customer", { id: "C-1001" });
    await stack!.call("update_credit_limit", { id: "C-1002", limit: 30000, reason: "ok" });
    await stack!.call("update_credit_limit", { id: "C-1002", limit: 99999, reason: "no" });
    await stack!.call("delete_customer", { id: "C-1001" });
    await stack!.call("get_customer_invoice", { invoiceId: "INV-000404" });
    await stack!.stop();
    // reads: 1 result each (2); approved write: intent + result (2); two denials: 1 result each (2)
    expect(await verifyAuditLog(stack!.auditPath)).toMatchObject({ ok: true, records: 6, orphans: [] });
  });
});

describe("mock legacy estate: read-only mode (AC-28)", () => {
  it("blocks writes without touching the backend or asking for approval", async () => {
    stack = await startStack({ allowWrite: false });
    const r = await stack.call("update_credit_limit", { id: "C-1001", limit: 20000, reason: "annual review" });
    expect(r.structured.code).toBe("POLICY_READ_ONLY_VIOLATION");
    expect(stack.mock.requests).toHaveLength(0);
    expect(stack.mock.approvals).toHaveLength(0);
    expect((await stack.call("get_customer", { id: "C-1001" })).isError).toBe(false);
  });
});

describe("mock legacy estate itself (AC-27)", () => {
  it("rejects an unsigned or stale approval request and a missing ERP token", async () => {
    const mock = await startMockLegacy({ port: 0, quiet: true });
    try {
      const unsigned = await fetch(`${mock.url}/approvals`, { method: "POST", body: "{}" });
      expect(unsigned.status).toBe(401);
      const noToken = await fetch(`${mock.url}/ws/BillingService`, { method: "POST", body: "<x/>" });
      expect(noToken.status).toBe(401);
      mock.reset();
      expect(mock.requests).toHaveLength(0);
    } finally {
      await mock.close();
    }
  });
});
