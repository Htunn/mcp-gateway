import Fastify from "fastify";
import { z } from "zod";
import { bearerAuthenticator, createMcpGateway } from "@htunn/mcp-gateway";
import { mcpPlugin } from "@htunn/mcp-gateway/fastify";

const gateway = createMcpGateway({ name: "erp", version: "1.0.0" }, { audit: { jsonlPath: "./logs/audit.jsonl" } });
gateway.registerTool({
  name: "get_invoice",
  description: "Fetch an invoice",
  risk: "read",
  inputSchema: z.object({ id: z.string().regex(/^INV-\d{6}$/) }),
  execute: async ({ id }) => ({ id, total: 120 }),
});

const app = Fastify();
await app.register(mcpPlugin(gateway, { authenticate: bearerAuthenticator([{ label: "agent", token: process.env.MCP_TOKEN }]) }));
await app.listen({ port: 3000, host: "127.0.0.1" });
