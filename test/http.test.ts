import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import express from "express";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { bearerAuthenticator, ConfigError, createMcpGateway } from "../src/index.js";
import { mcpMiddleware } from "../src/transports/express.js";
import { mcpPlugin } from "../src/transports/fastify.js";
import { readTool, startGateway, TOKEN, type Running } from "./helpers.js";

let running: Running | undefined;
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await running?.close();
  running = undefined;
  while (closers.length) await closers.pop()!();
});

describe("HTTP hardening (AC-7, AC-8, SDR-001)", () => {
  it("refuses to create a handler without an authenticator (AC-7)", () => {
    const gw = createMcpGateway({ name: "t", version: "1" });
    expect(() => gw.handler()).toThrow(ConfigError);
    expect(() => gw.handler({ insecureNoAuth: true })).not.toThrow();
  });

  it("returns 403 for a non-allow-listed Origin and 401 for missing or wrong credentials, before any tool logic", async () => {
    running = await startGateway({ tools: [readTool()], http: { allowedOrigins: ["https://app.example.com"] } });
    const post = (headers: Record<string, string>) =>
      fetch(running!.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    const bad = await post({ origin: "https://evil.example", authorization: `Bearer ${TOKEN}` });
    expect(bad.status).toBe(403);
    expect((await bad.json() as any).error.message).toBe("Forbidden origin");
    const none = await post({});
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toBe("Bearer");
    expect(await none.text()).not.toContain("get_thing");
    expect((await post({ authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post({ origin: "https://app.example.com", authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    expect((await post({ authorization: `Bearer ${TOKEN}` })).status).toBe(200);
  });

  it("answers GET and DELETE with 405 and unknown paths with 404 (ADR-003)", async () => {
    running = await startGateway({ tools: [readTool()] });
    expect((await fetch(running.url, { headers: { authorization: `Bearer ${TOKEN}`, accept: "text/event-stream" } })).status).toBe(405);
    expect((await fetch(running.url, { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(405);
    expect((await fetch(running.url.replace("/mcp", "/other"), { method: "POST" })).status).toBe(404);
  });

  it("enforces content type, body size and JSON validity", async () => {
    running = await startGateway({ tools: [readTool()], http: { maxBodyBytes: 200 } });
    const h = { authorization: `Bearer ${TOKEN}`, accept: "application/json, text/event-stream" };
    expect((await fetch(running.url, { method: "POST", headers: { ...h, "content-type": "text/plain" }, body: "{}" })).status).toBe(415);
    expect((await fetch(running.url, { method: "POST", headers: { ...h, "content-type": "application/json" }, body: "x".repeat(500) })).status).toBe(413);
    expect((await fetch(running.url, { method: "POST", headers: { ...h, "content-type": "application/json" }, body: "{nope" })).status).toBe(400);
  });

  it("rate limits per actor and throttles repeated failed authentication", async () => {
    running = await startGateway({ tools: [readTool()], http: { rateLimit: { perActorPerMinute: 3 } } });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await running.rpc("tools/list")).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);

    const bad: number[] = [];
    for (let i = 0; i < 22; i++) {
      bad.push((await fetch(running.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status);
    }
    expect(bad.slice(0, 20).every((s) => s === 401)).toBe(true);
    expect(bad[21]).toBe(429);
  });

  it("serves 503 while draining", async () => {
    running = await startGateway({ tools: [readTool()] });
    await running.gateway.close({ drainMs: 10 });
    expect((await running.rpc("tools/list")).status).toBe(503);
  });

  it("works across two independent instances with no shared state (ADR-003, NFR-2)", async () => {
    const a = await startGateway({ tools: [readTool()] });
    const b = await startGateway({ tools: [readTool()] });
    try {
      expect((await a.call("get_thing", {})).isError).toBeUndefined();
      expect((await b.call("get_thing", {})).isError).toBeUndefined();
      expect((await a.call("get_thing", {})).isError).toBeUndefined();
    } finally {
      await a.close();
      await b.close();
    }
  });
});

describe("MCP SDK client interoperability (AC-1, AC-2)", () => {
  it("lists and calls tools through the official client over Streamable HTTP", async () => {
    running = await startGateway({
      tools: [readTool({ inputSchema: z.object({ id: z.string() }), execute: async (a: any) => ({ echoed: a.id }) })],
    });
    const client = new Client({ name: "c", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(running.url), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual(["get_thing"]);
    const res: any = await client.callTool({ name: "get_thing", arguments: { id: "abc" } });
    expect(res.structuredContent).toEqual({ echoed: "abc" });
    const denied: any = await client.callTool({ name: "get_thing", arguments: {} });
    expect(denied.isError).toBe(true);
    await client.close();
  });
});

describe("framework mounting (AC-1, ADR-002)", () => {
  it("mounts on Express in at most 15 added lines", async () => {
    const snippet = readFileSync(new URL("../examples/express-cjs/server.cjs", import.meta.url), "utf8");
    const marker = snippet.split("\n").filter((l) => /gateway-snippet:(start|end)/.test(l));
    expect(marker).toHaveLength(2);
    const [start, end] = marker.map((m) => snippet.split("\n").indexOf(m)) as [number, number];
    expect(end - start - 1).toBeLessThanOrEqual(15);
  });

  it("serves MCP from an Express app mounted at /mcp, reusing express.json()", async () => {
    const gw = createMcpGateway({ name: "x", version: "1" });
    gw.registerTool(readTool({ execute: async () => ({ via: "express" }) }));
    const app = express();
    app.use(express.json());
    app.use("/mcp", mcpMiddleware(gw, { authenticate: bearerAuthenticator([{ label: "t", token: TOKEN }]) }));
    const server = createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    closers.push(async () => {
      await gw.close({ drainMs: 100 });
      server.closeAllConnections();
      server.close();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const client = new Client({ name: "c", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
    const res: any = await client.callTool({ name: "get_thing", arguments: {} });
    expect(res.structuredContent).toEqual({ via: "express" });
    await client.close();
  });

  it("works when the handler is passed straight to app.use (Express supplies next as 3rd argument)", async () => {
    const gw = createMcpGateway({ name: "x", version: "1" });
    gw.registerTool(readTool({ execute: async () => ({ via: "direct" }) }));
    const app = express();
    app.use("/mcp", gw.handler({ authenticate: bearerAuthenticator([{ label: "t", token: TOKEN }]) }));
    const server = createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    closers.push(async () => {
      await gw.close({ drainMs: 100 });
      server.closeAllConnections();
      server.close();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const client = new Client({ name: "c", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
    expect(((await client.callTool({ name: "get_thing", arguments: {} })) as any).structuredContent).toEqual({ via: "direct" });
    await client.close();
  });

  it("serves MCP from a Fastify app", async () => {
    const gw = createMcpGateway({ name: "x", version: "1" });
    gw.registerTool(readTool({ execute: async () => ({ via: "fastify" }) }));
    const app = Fastify();
    await app.register(mcpPlugin(gw, { authenticate: bearerAuthenticator([{ label: "t", token: TOKEN }]) }));
    await app.listen({ port: 0, host: "127.0.0.1" });
    closers.push(async () => {
      await gw.close({ drainMs: 100 });
      await app.close();
    });
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/mcp`;
    const client = new Client({ name: "c", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
    expect(((await client.callTool({ name: "get_thing", arguments: {} })) as any).structuredContent).toEqual({ via: "fastify" });
    await client.close();
  });
});
