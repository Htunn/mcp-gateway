// Demo client: connects to the local stack with the official MCP SDK and walks through the scenarios.
//   npm run dev        (terminal 1)
//   npm run dev:demo   (terminal 2)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const url = process.env.MCP_URL ?? "http://127.0.0.1:3100/mcp";
const token = process.env.MCP_TOKEN ?? "local-dev-token-0123456789abcdef0123456789";

const client = new Client({ name: "demo-agent", version: "1.0.0" });
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
} catch (e) {
  console.error(`Cannot reach the gateway at ${url}. Is \`npm run dev\` running?`);
  process.exit(1);
}

const show = (title, result) => {
  const text = result.content?.[0]?.text ?? "";
  const clipped = text.length > 220 ? `${text.slice(0, 220)}…` : text;
  console.log(`\n▶ ${title}\n  ${result.isError ? "✗" : "✓"} ${clipped.replace(/\n/g, "\n    ")}`);
};
const call = async (title, name, args = {}) => show(title, await client.callTool({ name, arguments: args }));

console.log("Tools:", (await client.listTools()).tools.map((t) => t.name).join(", "));

await call("SOAP invoice, projected to id, amount, status", "get_customer_invoice", { invoiceId: "INV-000001" });
await call("SOAP invoice without projection: SSN is redacted", "get_invoice_unfiltered", { invoiceId: "INV-000001" });
await call("SOAP fault leaks a stack trace and DB host upstream; the client gets only a code", "get_customer_invoice", { invoiceId: "INV-000404" });
await call("XML injection attempt is escaped on the wire (the backend sees text, not elements)", "lookup_invoice_loose", { invoiceId: "INV-000001</InvoiceId><Admin/>" });
await call("REST customer: SSN, NRIC and card are redacted", "get_customer", { id: "C-1001" });
await call("Write approved by the mock webhook", "update_credit_limit", { id: "C-1001", limit: 20000, reason: "annual review" });
await call("Write denied by the webhook (limit above 50000)", "update_credit_limit", { id: "C-1001", limit: 90000, reason: "too generous" });
await call("Destructive call denied by the webhook", "delete_customer", { id: "C-1002" });
await call("Redirect to a metadata address is not followed", "fetch_redirect");
await call("Slow backend times out", "slow_lookup", { ms: 3000 });
await call("Large response is truncated", "fetch_big");
await call("CLI program", "monthly_report", { month: "2026-01" });
await call("Invalid arguments are rejected before any backend call", "get_customer", { id: "../etc/passwd" });

await client.close();
console.log("\nDone. See ./logs/dev-audit.jsonl and `npx mcp-gateway audit-verify ./logs/dev-audit.jsonl`.");
