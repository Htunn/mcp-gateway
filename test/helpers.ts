import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createMcpGateway } from "../src/index.js";
import type { Actor, GatewayPolicyConfig, HttpOptions, LegacyToolDefinition, McpGateway } from "../src/index.js";

export const TOKEN = "t".repeat(40);

export async function tmpDir(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "mcpgw-"));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

export const bearerActor = (roles: string[] = []): HttpOptions["authenticate"] => async (req) =>
  req.headers.authorization === `Bearer ${TOKEN}` ? ({ id: "tester", roles, auth: "host" } as Actor) : null;

export interface Running {
  url: string;
  gateway: McpGateway;
  server: Server;
  rpc(method: string, params?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any }>;
  call(name: string, args?: unknown, headers?: Record<string, string>): Promise<{ isError?: boolean; text: string; structured?: any; raw: any }>;
  close(): Promise<void>;
}

export async function startGateway(opts: {
  tools?: LegacyToolDefinition[];
  policy?: GatewayPolicyConfig;
  http?: HttpOptions;
  roles?: string[];
}): Promise<Running> {
  const gateway = createMcpGateway({ name: "test", version: "0.0.0" }, opts.policy);
  for (const t of opts.tools ?? []) gateway.registerTool(t);
  const handler = gateway.handler({ authenticate: bearerActor(opts.roles), ...opts.http });
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;

  let id = 1;
  const rpc: Running["rpc"] = async (method, params, headers = {}) => {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${TOKEN}`,
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params }),
    });
    const text = await res.text();
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, body };
  };
  return {
    url,
    gateway,
    server,
    rpc,
    async call(name, args, headers) {
      const { body } = await rpc("tools/call", { name, arguments: args ?? {} }, headers);
      const result = body.result ?? {};
      return { isError: result.isError, text: result.content?.[0]?.text ?? "", structured: result.structuredContent, raw: body };
    },
    async close() {
      await gateway.close({ drainMs: 500 });
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

export function readTool(over: Partial<LegacyToolDefinition> = {}): LegacyToolDefinition {
  return {
    name: "get_thing",
    description: "Reads a thing",
    risk: "read",
    inputSchema: z.object({ id: z.string().max(50).optional() }),
    execute: async () => ({ ok: true }),
    ...over,
  };
}
