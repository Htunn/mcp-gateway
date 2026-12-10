// Mock legacy estate for local development and end-to-end tests. NOT for production use.
//
// Simulates the awkward things real legacy systems do:
//   * SOAP/XML billing service that needs a bearer token and returns sensitive fields
//   * SOAP faults that leak stack traces, hostnames and SQL errors
//   * REST customer API with read, write and delete
//   * slow responses, redirects to a cloud-metadata address, oversized responses
//   * an approval webhook that verifies the gateway's HMAC signature
//
// Run standalone:  node examples/mock-legacy/server.mjs      (PORT env, default 4010)
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export const DEFAULTS = Object.freeze({
  host: "127.0.0.1",
  port: 4010,
  erpToken: "erp-secret-token",
  approverSecret: "local-approver-secret",
});

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const envelope = (inner) =>
  `<?xml version="1.0" encoding="UTF-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>${inner}</soap:Body></soap:Envelope>`;

function seedData() {
  return {
    customers: new Map([
      ["C-1001", { id: "C-1001", name: "Alice Tan", email: "alice@example.com", ssn: "123-45-6789", nric: "S1234567D", creditCard: "4111 1111 1111 1111", creditLimit: 10000, segment: "retail" }],
      ["C-1002", { id: "C-1002", name: "Bob Lim", email: "bob@example.com", ssn: "987-65-4321", nric: "T7654321A", creditCard: "5500 0000 0000 0004", creditLimit: 25000, segment: "corporate" }],
    ]),
    invoices: new Map([
      ["INV-000001", { id: "INV-000001", customerId: "C-1001", amount: "120.50", status: "PAID", costCenter: "CC-77-INTERNAL", customerSsn: "123-45-6789" }],
      ["INV-000002", { id: "INV-000002", customerId: "C-1002", amount: "980.00", status: "OPEN", costCenter: "CC-12-INTERNAL", customerSsn: "987-65-4321" }],
    ]),
  };
}

async function readBody(req, max = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > max) throw new Error("body too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Starts the mock estate.
 * @param {{ host?: string, port?: number, erpToken?: string, approverSecret?: string, quiet?: boolean }} [options]
 */
export async function startMockLegacy(options = {}) {
  const host = options.host ?? DEFAULTS.host;
  const erpToken = options.erpToken ?? DEFAULTS.erpToken;
  const approverSecret = options.approverSecret ?? DEFAULTS.approverSecret;
  const quiet = options.quiet === true;

  const state = { data: seedData(), requests: [], approvals: [] };
  const logLine = (msg) => {
    if (!quiet) process.stdout.write(`[mock-legacy] ${msg}\n`);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://mock");
    const path = url.pathname;
    let body = "";
    try {
      body = await readBody(req);
    } catch {
      res.writeHead(413).end();
      return;
    }
    const entry = { method: req.method, url: req.url, soapAction: req.headers.soapaction, authorization: req.headers.authorization, body };
    state.requests.push(entry);
    logLine(`${req.method} ${req.url}`);

    const send = (status, payload, type = "application/json") => {
      const text = typeof payload === "string" ? payload : JSON.stringify(payload);
      res.writeHead(status, { "content-type": type });
      res.end(text);
    };

    try {
      // ---- SOAP billing service -------------------------------------------------------------
      if (req.method === "POST" && path === "/ws/BillingService") {
        if (req.headers.authorization !== `Bearer ${erpToken}`) return send(401, "unauthorized", "text/plain");
        const id = /<InvoiceId>([\s\S]*?)<\/InvoiceId>/.exec(body)?.[1] ?? "";
        const invoice = state.data.invoices.get(id);
        if (!invoice) {
          // Deliberately leaks internals, like a real legacy stack trace would.
          return send(
            500,
            envelope(
              `<soap:Fault><faultcode>soap:Server</faultcode><faultstring>java.lang.NullPointerException at com.acme.billing.InvoiceDao.find(InvoiceDao.java:88) connecting to db-prod-03 10.20.30.40:1521 (ORA-00942: table or view does not exist) for invoice ${xml(id)}</faultstring></soap:Fault>`,
            ),
            "text/xml",
          );
        }
        return send(
          200,
          envelope(
            `<GetInvoiceResponse xmlns="http://acme.example/billing"><InvoiceId>${xml(invoice.id)}</InvoiceId><Amount>${xml(invoice.amount)}</Amount><Status>${xml(invoice.status)}</Status><CustomerSSN>${xml(invoice.customerSsn)}</CustomerSSN><InternalCostCenter>${xml(invoice.costCenter)}</InternalCostCenter></GetInvoiceResponse>`,
          ),
          "text/xml",
        );
      }

      // ---- REST customer API -----------------------------------------------------------------
      const customerMatch = /^\/api\/customers\/([^/]+)(\/credit-limit)?$/.exec(path);
      if (customerMatch) {
        const customer = state.data.customers.get(customerMatch[1]);
        if (!customer) return send(404, { error: "customer not found" });
        if (req.method === "GET" && !customerMatch[2]) return send(200, customer);
        if (req.method === "DELETE" && !customerMatch[2]) {
          state.data.customers.delete(customer.id);
          return send(200, { deleted: true, id: customer.id });
        }
        if (req.method === "POST" && customerMatch[2]) {
          let payload;
          try {
            payload = JSON.parse(body);
          } catch {
            return send(400, { error: "invalid JSON" });
          }
          if (typeof payload.limit !== "number" || payload.limit < 0 || payload.limit > 1_000_000) return send(400, { error: "limit must be a number between 0 and 1000000" });
          customer.creditLimit = payload.limit;
          return send(200, { id: customer.id, creditLimit: customer.creditLimit, reason: String(payload.reason ?? "") });
        }
        return send(405, { error: "method not allowed" });
      }

      // ---- Misbehaving endpoints -------------------------------------------------------------
      if (req.method === "GET" && path === "/api/slow") {
        const requested = Number.parseInt(url.searchParams.get("ms") ?? "", 10);
        const ms = Number.isFinite(requested) ? Math.max(0, Math.min(requested, 30_000)) : 1000;
        const timer = setTimeout(() => send(200, { waited: ms }), ms);
        res.on("close", () => clearTimeout(timer));
        return;
      }
      if (req.method === "GET" && path === "/api/redirect") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
        return res.end();
      }
      if (req.method === "GET" && path === "/api/big") {
        return send(200, { rows: Array.from({ length: 20_000 }, (_, i) => ({ i, note: "lorem ipsum dolor sit amet" })) });
      }

      // ---- Approval webhook (verifies the gateway's HMAC signature) --------------------------
      if (req.method === "POST" && path === "/approvals") {
        const ts = String(req.headers["x-mcp-timestamp"] ?? "");
        const sig = String(req.headers["x-mcp-signature"] ?? "");
        const expected = `sha256=${createHmac("sha256", approverSecret).update(`${ts}.${body}`).digest("hex")}`;
        const fresh = Math.abs(Date.now() / 1000 - Number(ts)) < 300;
        const valid = sig.length === expected.length && timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
        if (!fresh || !valid) return send(401, { error: "bad signature" });
        const request = JSON.parse(body);
        let approved = true;
        let reason = "auto-approved by the local mock";
        if (request.risk === "destructive") {
          approved = false;
          reason = "destructive operations need a change ticket";
        } else if (typeof request.args?.limit === "number" && request.args.limit > 50_000) {
          approved = false;
          reason = "credit limit above 50000 needs a manager";
        }
        state.approvals.push({ toolName: request.toolName, risk: request.risk, actor: request.actor?.id, approved, reason });
        return send(200, { approved, reason, approver: "mock-approver" });
      }

      // ---- Dev helpers -----------------------------------------------------------------------
      if (req.method === "GET" && path === "/__admin/requests") return send(200, state.requests);
      if (req.method === "POST" && path === "/__admin/reset") {
        state.data = seedData();
        state.requests.length = 0;
        state.approvals.length = 0;
        return send(200, { reset: true });
      }
      if (req.method === "GET" && path === "/healthz") return send(200, { ok: true });

      return send(404, { error: "not found" });
    } catch (e) {
      return send(500, { error: e instanceof Error ? e.message : "error" });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? DEFAULTS.port, host, resolve);
  });
  const port = server.address().port;

  return {
    port,
    hostPort: `${host}:${port}`,
    url: `http://${host}:${port}`,
    erpToken,
    approverSecret,
    requests: state.requests,
    approvals: state.approvals,
    get customers() {
      return state.data.customers;
    },
    reset() {
      state.data = seedData();
      state.requests.length = 0;
      state.approvals.length = 0;
    },
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mock = await startMockLegacy({ port: Number(process.env.PORT) || DEFAULTS.port });
  process.stdout.write(
    [
      `Mock legacy estate listening on ${mock.url}`,
      "  SOAP   POST /ws/BillingService     (Authorization: Bearer erp-secret-token; try INV-000001, INV-000404 for a fault)",
      "  REST   GET|DELETE /api/customers/C-1001,  POST /api/customers/C-1001/credit-limit",
      "  Slow   GET /api/slow?ms=3000       Redirect GET /api/redirect      Big GET /api/big",
      "  Hook   POST /approvals             (signed by the gateway; rules: destructive denied, limit > 50000 denied)",
      "  Admin  GET /__admin/requests       POST /__admin/reset",
      "Press Ctrl+C to stop.",
      "",
    ].join("\n"),
  );
  const stop = () => void mock.close().then(() => process.exit(0));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
