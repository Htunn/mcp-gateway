import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run, type CliHandle } from "../src/cli-main.js";
import { verifyAuditLog } from "../src/telemetry/audit-verify.js";
import { tmpDir } from "./helpers.js";

const TOKEN = "k".repeat(40);
let dir: string;
let cleanup: () => Promise<void>;
let backend: Server;
let backendUrl: string;
let handles: CliHandle[] = [];
let stderr: string[];

beforeEach(async () => {
  ({ dir, cleanup } = await tmpDir());
  stderr = [];
  vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => {
    stderr.push(String(s));
    return true;
  }) as never);
  vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
  backend = createServer((req, res) => {
    if (req.url === "/slow") {
      setTimeout(() => res.writeHead(200, { "content-type": "text/xml" }).end("<Envelope><Body><R><InvoiceId>INV-000001</InvoiceId><SSN>111</SSN></R></Body></Envelope>"), 500);
    } else {
      res.writeHead(200, { "content-type": "text/xml" }).end("<Envelope><Body><R><InvoiceId>INV-000001</InvoiceId><SSN>111</SSN></R></Body></Envelope>");
    }
  });
  await new Promise<void>((r) => backend.listen(0, "127.0.0.1", r));
  backendUrl = `127.0.0.1:${(backend.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const h of handles) await h.shutdown?.();
  handles = [];
  backend.closeAllConnections();
  backend.close();
  await cleanup();
});

async function manifest(extra = "", server = `transport: http, host: 127.0.0.1, port: 0, healthPort: 0, auth: { type: bearer, tokensEnv: GW_TOKENS }`) {
  const file = join(dir, "gateway.yaml");
  await writeFile(
    file,
    `
version: "1.0"
server: { name: gw, version: 1.0.0, ${server} }
policies:
  redaction: { jsonFields: [ssn] }
  audit: { jsonlPath: "${join(dir, "audit.jsonl")}" }
${extra}
tools:
  - name: get_invoice
    description: d
    risk: read
    inputSchema: { invoiceId: { type: string, pattern: "^INV-[0-9]{6}$", maxLength: 10, required: true } }
    outputFields: [InvoiceId, SSN]
    adapter: { type: http, method: GET, url: "http://${backendUrl}/{{invoiceId}}", allowedHosts: ["${backendUrl}"] }
  - name: get_slow
    description: d
    risk: read
    inputSchema: {}
    adapter: { type: http, method: GET, url: "http://${backendUrl}/slow", allowedHosts: ["${backendUrl}"] }
`,
    { mode: 0o600 },
  );
  return file;
}

const env: NodeJS.ProcessEnv = { GW_TOKENS: `agent:${TOKEN}` };
const start = async (args: string[], e = env) => {
  const h = await run(args, e);
  handles.push(h);
  return h;
};
const clientFor = async (h: CliHandle) => {
  const url = new URL(`http://127.0.0.1:${(h.httpServer!.address() as AddressInfo).port}/mcp`);
  const client = new Client({ name: "c", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
  return client;
};

describe("CLI over http (AC-2)", () => {
  it("serves governed tools from a YAML manifest and audits calls", async () => {
    const h = await start(["--config", await manifest()]);
    expect(h.code).toBeUndefined();
    const client = await clientFor(h);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["get_invoice", "get_slow"]);
    const res: any = await client.callTool({ name: "get_invoice", arguments: { invoiceId: "INV-000001" } });
    expect(res.structuredContent).toEqual({ R: { InvoiceId: "INV-000001", SSN: "[REDACTED]" } });
    const bad: any = await client.callTool({ name: "get_invoice", arguments: { invoiceId: "x" } });
    expect(bad.isError).toBe(true);
    await client.close();
    await h.shutdown!();
    expect(await verifyAuditLog(join(dir, "audit.jsonl"))).toMatchObject({ ok: true, records: 2 });
  });

  it("exposes health, readiness and metrics on the health port, and no tool detail", async () => {
    const file = await manifest("", `transport: http, host: 127.0.0.1, port: 0, healthPort: 39321, auth: { type: bearer, tokensEnv: GW_TOKENS }`);
    const h = await start(["--config", file]);
    const get = async (p: string) => fetch(`http://127.0.0.1:39321${p}`);
    expect((await get("/healthz")).status).toBe(200);
    const ready = await get("/readyz");
    expect(ready.status).toBe(200);
    expect(await ready.text()).not.toContain("get_invoice");
    const client = await clientFor(h);
    await client.callTool({ name: "get_invoice", arguments: { invoiceId: "INV-000001" } });
    await client.close();
    expect(await (await get("/metrics")).text()).toContain("mcp_gateway_calls_total");
    expect((await get("/nope")).status).toBe(404);
    expect((await fetch("http://127.0.0.1:39321/healthz", { method: "POST" })).status).toBe(405);
    await h.shutdown!();
    await expect(get("/healthz")).rejects.toBeDefined();
  });

  it("runs with --allow-write and records the override in the audit log", async () => {
    const file = await manifest();
    const h = await start(["--config", file, "--allow-write"]);
    const client = await clientFor(h);
    await client.callTool({ name: "get_invoice", arguments: { invoiceId: "INV-000001" } });
    await client.close();
    await h.shutdown!();
    const rec = JSON.parse((await readFile(join(dir, "audit.jsonl"), "utf8")).trim().split("\n")[0]!);
    expect(rec.policyDecisions).toContain("cli_allow_write");
  });
});

describe("CLI startup refusals and exit codes (AC-7, AC-14)", () => {
  it("exits 2 with a message when http has no authentication (AC-7), and opens no port", async () => {
    const file = await manifest("", "transport: http, host: 127.0.0.1, port: 0, healthPort: 0");
    const h = await run(["--config", file], {});
    expect(h.code).toBe(2);
    expect(h.httpServer).toBeUndefined();
    expect(stderr.join("")).toContain("authentication is required");
  });

  it("exits 2 for --insecure-no-auth on a non-loopback bind", async () => {
    const file = await manifest("", "transport: http, host: 0.0.0.0, port: 0, healthPort: 0");
    expect((await run(["--config", file, "--insecure-no-auth"], {})).code).toBe(2);
    expect(stderr.join("")).toContain("loopback");
  });

  it("starts with --insecure-no-auth on loopback", async () => {
    const file = await manifest("", "transport: http, host: 127.0.0.1, port: 0, healthPort: 0");
    const h = await start(["--config", file, "--insecure-no-auth"], {});
    expect(h.code).toBeUndefined();
  });

  it("exits 2 naming the offending path and never echoing secrets (AC-14)", async () => {
    const file = join(dir, "bad.yaml");
    await writeFile(file, `version: "1.0"\nserver: { name: s, version: "1", transport: stdio }\ntools:\n  - name: t\n    description: d\n    adapter: { type: http, method: GET, url: "http://h:1/", allowedHosts: ["h:1"], headers: { A: "\${SECRET_NOT_SET}" } }\n    risk: read\n`);
    const h = await run(["--config", file], { OTHER: "top-secret-value" });
    expect(h.code).toBe(2);
    const out = stderr.join("");
    expect(out).toContain("SECRET_NOT_SET");
    expect(out).not.toContain("top-secret-value");
  });

  it("exits 2 for unknown flags, missing --config, unknown commands and bad log level", async () => {
    expect((await run(["--bogus"], {})).code).toBe(2);
    expect((await run([], {})).code).toBe(2);
    expect((await run(["frobnicate"], {})).code).toBe(2);
    expect((await run(["--config", "x", "--log-level", "loud"], {})).code).toBe(2);
    expect((await run(["--config", "/nonexistent.yaml"], {})).code).toBe(2);
  });

  it("supports --help, --version and --validate", async () => {
    expect((await run(["--help"], {})).code).toBe(0);
    expect((await run(["--version"], {}, "9.9.9")).code).toBe(0);
    const file = await manifest();
    expect((await run(["--config", file, "--validate"], env)).code).toBe(0);
  });

  it("exits 1 when the port is already taken", async () => {
    const file = await manifest();
    const first = await start(["--config", file]);
    const port = (first.httpServer!.address() as AddressInfo).port;
    const clash = await manifest("", `transport: http, host: 127.0.0.1, port: ${port}, healthPort: 0, auth: { type: bearer, tokensEnv: GW_TOKENS }`);
    expect((await run(["--config", clash], env)).code).toBe(1);
  });
});

describe("graceful shutdown (AC-15)", () => {
  it("finishes in-flight calls, refuses new ones, flushes the audit log and resolves", async () => {
    const h = await start(["--config", await manifest()]);
    const client = await clientFor(h);
    const inflight = client.callTool({ name: "get_slow", arguments: {} }) as Promise<any>;
    await new Promise((r) => setTimeout(r, 150));
    const down = h.shutdown!();
    const res = await inflight;
    expect(res.isError).toBeUndefined();
    await down;
    expect(h.httpServer!.listening).toBe(false);
    expect(await verifyAuditLog(join(dir, "audit.jsonl"))).toMatchObject({ ok: true, records: 1 });
  });
});

describe("audit-verify command", () => {
  it("passes on an intact log and fails with exit 1 on a tampered one", async () => {
    const h = await start(["--config", await manifest()]);
    const client = await clientFor(h);
    for (let i = 0; i < 3; i++) await client.callTool({ name: "get_invoice", arguments: { invoiceId: "INV-000001" } });
    await client.close();
    await h.shutdown!();
    const log = join(dir, "audit.jsonl");
    expect((await run(["audit-verify", log, "--report-orphans"], {})).code).toBe(0);
    const text = await readFile(log, "utf8");
    await writeFile(log, text.replace('"status":"ok"', '"status":"denied"'));
    expect((await run(["audit-verify", log], {})).code).toBe(1);
    expect(stderr.join("")).toContain("FAILED");
    expect((await run(["audit-verify"], {})).code).toBe(2);
    expect((await run(["audit-verify", join(dir, "missing.jsonl")], {})).code).toBe(1);
  });
});
