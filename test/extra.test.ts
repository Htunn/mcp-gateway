import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createCliAdapter } from "../src/adapters/cli-adapter.js";
import { renderArgs, renderBody } from "../src/adapters/template.js";
import { jwtAuthenticator } from "../src/auth/jwt.js";
import { createMcpGateway } from "../src/index.js";
import { project, sanitizeOutput } from "../src/policies/output-limiter.js";
import { Redactor } from "../src/policies/pii-redactor.js";
import { parseXml, XmlParseError } from "../src/policies/xml-lite.js";

const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const SECRET = "z".repeat(40);
const NOW = 1_800_000_000;
const token = (payload: Record<string, unknown>) => {
  const input = `${b64u({ alg: "HS256" })}.${b64u(payload)}`;
  return `${input}.${createHmac("sha256", SECRET).update(input).digest("base64url")}`;
};
const req = (t: string) => ({ headers: { authorization: `Bearer ${t}` }, socket: {} }) as unknown as IncomingMessage;

describe("jwt roles and JWKS failure modes", () => {
  const base = { iss: "i", aud: "a", sub: "u", exp: NOW + 100 };
  it("reads space-separated and custom roles claims", async () => {
    const auth = jwtAuthenticator({ issuer: "i", audience: "a", secret: SECRET, now: () => NOW, rolesClaim: "scope" });
    expect((await auth(req(token({ ...base, scope: "read write" }))))?.roles).toEqual(["read", "write"]);
    expect((await auth(req(token({ ...base, scope: 5 }))))?.roles).toEqual([]);
  });

  it("rejects when the JWKS endpoint fails or returns unusable keys", async () => {
    const server = createServer((r, res) => (r.url === "/bad" ? res.writeHead(500).end() : res.writeHead(200).end('{"keys":[{"kty":"oct"}]}')));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as AddressInfo).port;
      for (const path of ["bad", "ok"]) {
        const auth = jwtAuthenticator({ issuer: "i", audience: "a", jwksUri: `http://127.0.0.1:${port}/${path}`, now: () => NOW });
        const t = `${b64u({ alg: "RS256", kid: "k" })}.${b64u(base)}.${Buffer.from("sig").toString("base64url")}`;
        expect(await auth(req(t))).toBeNull();
      }
    } finally {
      server.close();
    }
  });
});

describe("templates", () => {
  it("renders form bodies encoded, and no body for encoding none", () => {
    expect(renderBody("a={{x}}&b={{y}}", { x: "1 2", y: "&" }, "form")).toBe("a=1%202&b=%26");
    expect(renderBody("ignored", {}, "none")).toBeUndefined();
    expect(renderBody(undefined, {}, "xml")).toBeUndefined();
  });

  it("uses null for absent JSON slots and rejects control characters in whole-slot strings", () => {
    expect(JSON.parse(renderBody('{"a":"{{x}}","b":[1,"{{y}}"],"c":true}', { y: "s" }, "json") as string)).toEqual({ a: null, b: [1, "s"], c: true });
    expect(() => renderBody('{"a":"{{x}}"}', { x: "a\u0000b" }, "json")).toThrow();
  });

  it("drops argv elements whose slots are absent", () => {
    expect(renderArgs(["--a", "--b={{b}}", "{{c}}"], { c: "z" }, new Set())).toEqual(["--a", "z"]);
  });
});

describe("xml-lite details", () => {
  it("handles attributes, comments, processing instructions, self-closing tags and namespaces", () => {
    const v = parseXml(`<?xml version="1.0"?><!-- c --><ns:Root a="1" b='2'><ns:Empty/><ns:Item>1</ns:Item><ns:Item>2</ns:Item></ns:Root>`) as any;
    expect(v).toEqual({ Root: { Empty: "", Item: ["1", "2"] } });
  });

  it("rejects multiple roots and giant documents", () => {
    expect(() => parseXml("<a/><b/>")).toThrow(XmlParseError);
    expect(() => parseXml(`<r>${"<i/>".repeat(100_001)}</r>`)).toThrow(XmlParseError);
  });
});

describe("redaction and projection details", () => {
  it("masks values nested deeper than the safety limit", () => {
    let deep: any = { v: "x" };
    for (let i = 0; i < 70; i++) deep = { n: deep };
    expect(JSON.stringify(new Redactor().redactValue(deep))).toContain("[REDACTED]");
  });

  it("projects through arrays and yields an empty object when nothing matches", () => {
    expect(project({ rows: [{ id: 1, x: 2 }, { y: 3 }] }, new Set(["id"]))).toEqual({ rows: [{ id: 1 }] });
    expect(sanitizeOutput({ a: 1 }, { redactor: new Redactor(), maxOutputChars: 100, outputFields: ["zzz"] }).text).toBe("{}");
  });
});

describe("cli adapter edge cases", () => {
  const ctx = (signal: AbortSignal) => ({ traceId: "t", actor: { id: "a", roles: [], auth: "host" as const }, signal, toolName: "x" });
  it("kills immediately when the signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(createCliAdapter({ command: "/bin/sleep", args: ["30"], timeoutMs: 20_000 }).execute({}, ctx(ac.signal))).rejects.toBeDefined();
  });

  it("caps stderr volume too", async () => {
    const a = createCliAdapter({ command: "/bin/sh", args: ["-c", "yes e >&2 | head -c 100000; exit 1"], timeoutMs: 2000, maxOutputBytes: 500 });
    await expect(a.execute({}, ctx(new AbortController().signal))).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
  });
});

describe("stdio transport (AC-2)", () => {
  it("serves tools over stdio pipes with a configured actor", async () => {
    const gw = createMcpGateway({ name: "stdio-gw", version: "1" });
    gw.registerTool({ name: "open", description: "d", risk: "read", inputSchema: z.object({}), execute: async () => ({ ok: 1 }) });
    gw.registerTool({ name: "admin", description: "d", risk: "read", allowedRoles: ["admin"], inputSchema: z.object({}), execute: async () => ({ ok: 2 }) });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    await gw.connectStdio({ id: "local-dev", roles: ["admin"] }, { stdin, stdout });
    const lines = (async function* () {
      let buf = "";
      for await (const c of stdout) {
        buf += c;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          yield JSON.parse(buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
      }
    })();
    const rpc = async (m: object) => {
      stdin.write(`${JSON.stringify(m)}\n`);
      return (await lines.next()).value;
    };
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } })).result.serverInfo.name).toBe("stdio-gw");
    expect((await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).result.tools).toHaveLength(2);
    expect((await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "admin", arguments: {} } })).result.structuredContent).toEqual({ ok: 2 });
    await gw.close({ drainMs: 100 });
    stdin.end();
  });

  it("denies role-restricted tools to the default stdio actor", async () => {
    const gw = createMcpGateway({ name: "g", version: "1" });
    gw.registerTool({ name: "admin", description: "d", risk: "read", allowedRoles: ["admin"], inputSchema: z.object({}), execute: async () => 1 });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    await gw.connectStdio(undefined, { stdin, stdout });
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "admin", arguments: {} } })}\n`);
    const [chunk] = (await new Promise<Buffer[]>((r) => stdout.once("data", (c) => r([c]))));
    expect(JSON.parse(String(chunk)).result.structuredContent.code).toBe("FORBIDDEN");
    await gw.close({ drainMs: 100 });
  });
});
