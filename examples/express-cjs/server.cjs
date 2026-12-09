"use strict";
// Reference legacy CommonJS Express app. The block between the gateway-snippet markers is the
// whole integration (AC-1: at most 15 added lines).
const express = require("express");
const { z } = require("zod");
const { createMcpGateway, bearerAuthenticator } = require("@htunn/mcp-gateway");

const app = express();

// gateway-snippet:start
const gateway = createMcpGateway({ name: "erp", version: "1.0.0" }, { audit: { jsonlPath: "./logs/audit.jsonl" } });
gateway.registerTool({
  name: "get_invoice",
  description: "Fetch an invoice from the legacy billing module",
  risk: "read",
  inputSchema: z.object({ id: z.string().regex(/^INV-\d{6}$/) }),
  execute: ({ id }) => legacyInvoiceService.find(id),
});
const authenticate = bearerAuthenticator([{ label: "agent", token: process.env.MCP_TOKEN }]);
app.use("/mcp", gateway.handler({ authenticate, allowedOrigins: [] }));
// gateway-snippet:end

const legacyInvoiceService = { find: async (id) => ({ id, total: 120 }) };

if (require.main === module) {
  app.listen(3000, "127.0.0.1");
}
module.exports = { app, gateway };
