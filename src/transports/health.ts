import { createServer, type Server } from "node:http";
import type { McpGateway } from "../core/types.js";

/** Liveness, readiness and metrics for the sidecar. Exposes no tool or configuration detail. */
export function createHealthServer(gateway: McpGateway, opts: { metrics?: boolean } = {}): Server {
  return createServer((req, res) => {
    const url = (req.url ?? "/").split("?")[0];
    const reply = (status: number, body: string, type = "application/json") => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    };
    if (req.method !== "GET") return reply(405, '{"error":"method not allowed"}');
    if (url === "/healthz") return reply(200, '{"status":"ok"}');
    if (url === "/readyz") {
      const r = gateway.readiness();
      return reply(r.ready ? 200 : 503, JSON.stringify({ ready: r.ready, draining: r.draining }));
    }
    if (url === "/metrics" && opts.metrics !== false) return reply(200, gateway.metricsText(), "text/plain; version=0.0.4");
    return reply(404, '{"error":"not found"}');
  });
}
