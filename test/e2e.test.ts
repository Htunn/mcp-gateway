import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tmpDir } from "./helpers.js";

const ROOT = new URL("..", import.meta.url).pathname;
const CLI = join(ROOT, "dist/cli.js");
const TOKEN = "e".repeat(40);

let dir: string;
let cleanup: () => Promise<void>;
const procs: ChildProcess[] = [];

beforeAll(() => {
  execFileSync("npm", ["run", "build", "--silent"], { cwd: ROOT, stdio: "pipe" });
}, 180_000);

beforeEach(async () => {
  ({ dir, cleanup } = await tmpDir());
});
afterEach(async () => {
  for (const p of procs.splice(0)) p.kill("SIGKILL");
  await cleanup();
});

function launch(args: string[], env: Record<string, string> = {}): ChildProcess {
  const p = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["pipe", "pipe", "pipe"] });
  procs.push(p);
  return p;
}
const exited = (p: ChildProcess) => new Promise<number | null>((r) => (p.exitCode !== null ? r(p.exitCode) : p.once("exit", (c) => r(c))));

async function waitStarted(p: ChildProcess): Promise<{ port: number }> {
  const rl = createInterface({ input: p.stderr! });
  for await (const line of rl) {
    try {
      const rec = JSON.parse(line);
      if (rec.msg === "mcp-gateway started") return { port: rec.port };
    } catch {
      // not JSON
    }
  }
  throw new Error("gateway exited before starting");
}

describe("built CLI process (AC-2, AC-7, AC-14, AC-15)", () => {
  it("serves MCP over stdio and exits 0 when stdin closes", async () => {
    const file = join(dir, "stdio.yaml");
    await writeFile(
      file,
      `version: "1.0"
server: { name: cli-gw, version: 1.0.0, transport: stdio }
policies: { audit: { jsonlPath: "${join(dir, "a.jsonl")}" } }
tools:
  - name: say
    description: echo
    risk: read
    inputSchema: { word: { type: string, pattern: "^[a-z]+$", maxLength: 20, required: true } }
    adapter: { type: cli, command: /bin/echo, args: ["{{word}}"] }
`,
    );
    const p = launch(["--config", file]);
    const lines = createInterface({ input: p.stdout! })[Symbol.asyncIterator]();
    const send = (m: object) => p.stdin!.write(`${JSON.stringify(m)}\n`);
    const next = async () => JSON.parse((await lines.next()).value as string);

    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect((await next()).result.serverInfo.name).toBe("cli-gw");
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect((await next()).result.tools[0].name).toBe("say");
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "say", arguments: { word: "hello" } } });
    expect((await next()).result.content[0].text).toBe("hello\n");
    send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "say", arguments: { word: "-n" } } });
    expect((await next()).result.isError).toBe(true);
    p.stdin!.end();
    expect(await exited(p)).toBe(0);
    expect(execFileSync(process.execPath, [CLI, "audit-verify", join(dir, "a.jsonl")], { encoding: "utf8" })).toContain("4 records".replace("4", "2"));
  });

  it("starts over http, drains on SIGTERM and exits 0 (AC-15)", async () => {
    const file = join(dir, "http.yaml");
    await writeFile(
      file,
      `version: "1.0"
server: { name: cli-gw, version: 1.0.0, transport: http, host: 127.0.0.1, port: 0, healthPort: 0, drainMs: 5000, auth: { type: bearer, tokensEnv: GW_TOKENS } }
policies: { audit: { jsonlPath: "${join(dir, "h.jsonl")}" } }
tools:
  - name: nap
    description: sleeps
    risk: read
    inputSchema: {}
    adapter: { type: cli, command: /bin/sh, args: ["-c", "sleep 1; echo rested"] }
`,
    );
    const p = launch(["--config", file], { GW_TOKENS: `agent:${TOKEN}` });
    const { port } = await waitStarted(p);
    const call = fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nap", arguments: {} } }),
    }).then((r) => r.json() as Promise<any>);
    await new Promise((r) => setTimeout(r, 300));
    p.kill("SIGTERM");
    expect((await call).result.content[0].text).toBe("rested\n");
    expect(await exited(p)).toBe(0);
    expect(execFileSync(process.execPath, [CLI, "audit-verify", join(dir, "h.jsonl")], { encoding: "utf8" })).toContain("1 records");
  });

  it("exits 2 without authentication (AC-7) and for an invalid manifest (AC-14)", async () => {
    const noAuth = join(dir, "noauth.yaml");
    await writeFile(noAuth, `version: "1.0"\nserver: { name: s, version: "1", transport: http, host: 127.0.0.1, port: 0 }\n`);
    const a = launch(["--config", noAuth]);
    expect(await exited(a)).toBe(2);
    const bad = join(dir, "bad.yaml");
    await writeFile(bad, `version: "2.0"\nserver: {}\n`);
    const b = launch(["--config", bad]);
    let err = "";
    b.stderr!.on("data", (d) => (err += d));
    expect(await exited(b)).toBe(2);
    expect(err).toContain("configuration error");
  });

  it("prints a version and help", () => {
    expect(execFileSync(process.execPath, [CLI, "--version"], { encoding: "utf8" }).trim()).toMatch(/^\d+\.\d+\.\d+/);
    expect(execFileSync(process.execPath, [CLI, "--help"], { encoding: "utf8" })).toContain("Exit codes");
  });
});

describe("packaged entry points (NFR-8, ADR-002)", () => {
  const node = (args: string[]) => execFileSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH ?? "", MCP_TOKEN: TOKEN } });

  it("loads from CommonJS and ESM, including the subpath exports", () => {
    const cjs = node(["-e", `const m=require("@htunn/mcp-gateway");const e=require("@htunn/mcp-gateway/express");const f=require("@htunn/mcp-gateway/fastify");console.log(typeof m.createMcpGateway, typeof e.mcpMiddleware, typeof f.mcpPlugin)`]);
    expect(cjs.trim()).toBe("function function function");
    const esm = node(["--input-type=module", "-e", `import {createMcpGateway} from "@htunn/mcp-gateway";import {mcpPlugin} from "@htunn/mcp-gateway/fastify";console.log(typeof createMcpGateway, typeof mcpPlugin)`]);
    expect(esm.trim()).toBe("function function");
  });

  it("runs the reference CommonJS Express app (AC-1) against the built package", () => {
    const script = `
      const { app, gateway } = require("./examples/express-cjs/server.cjs");
      const s = app.listen(0, "127.0.0.1", async () => {
        const url = "http://127.0.0.1:" + s.address().port + "/mcp";
        const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + process.env.MCP_TOKEN },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_invoice", arguments: { id: "INV-000042" } } }) });
        console.log(JSON.stringify((await res.json()).result.structuredContent));
        await gateway.close({ drainMs: 100 }); s.close(); process.exit(0);
      });`;
    expect(node(["-e", script]).trim()).toBe('{"id":"INV-000042","total":120}');
  });
});
