import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { originAllowed } from "../auth/origin.js";
import { RateLimiter } from "../auth/rate-limit.js";
import { ConfigError } from "../core/errors.js";
import type { Actor, HttpOptions, NodeHandler } from "../core/types.js";
import type { Metrics } from "../telemetry/metrics.js";
import { log } from "../util/log.js";

const DEFAULT_MAX_BODY = 1024 * 1024;
const DEFAULT_RATE = 60;
const FAILED_AUTH_PER_MINUTE = 20;

export interface HttpHandlerDeps {
  opts: HttpOptions;
  buildServer: (actor: Actor, requestSignal: () => AbortSignal | undefined) => Server;
  isDraining: () => boolean;
  markStarted: () => void;
  active: { active: number };
  metrics: Metrics;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload), "cache-control": "no-store", ...headers });
  res.end(payload);
}

const rpcError = (code: number, message: string) => ({ jsonrpc: "2.0", error: { code, message }, id: null });

async function readJson(req: IncomingMessage, max: number): Promise<unknown> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max) throw new HttpError(413, "request body too large");
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > max) throw new HttpError(413, "request body too large");
    chunks.push(buf);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

function pathOf(req: IncomingMessage): { original: string; mounted: string; framework: boolean } {
  const strip = (u: string | undefined) => (u ?? "/").split("?")[0] ?? "/";
  const withOriginal = req as IncomingMessage & { originalUrl?: string; baseUrl?: string };
  return { original: strip(withOriginal.originalUrl ?? req.url), mounted: strip(req.url), framework: Boolean(withOriginal.baseUrl) };
}

/**
 * Stateless Streamable HTTP endpoint (ADR-003): every POST is authenticated, origin-checked,
 * rate-limited and answered independently; GET/DELETE are 405. Works as a plain node:http
 * handler, so Express and Fastify can mount it.
 */
export function createHttpHandler(deps: HttpHandlerDeps): NodeHandler {
  const { opts } = deps;
  if (!opts.authenticate && !opts.insecureNoAuth) {
    throw new ConfigError("handler.authenticate", "an authenticator is required; pass insecureNoAuth: true only for local development");
  }
  deps.markStarted();
  const path = opts.path ?? "/mcp";
  const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const allowedOrigins = opts.allowedOrigins ?? [];
  const limiter = new RateLimiter(opts.rateLimit?.perActorPerMinute ?? DEFAULT_RATE);
  const failedAuth = new RateLimiter(FAILED_AUTH_PER_MINUTE);
  if (opts.insecureNoAuth) log("warn", "HTTP handler running with authentication disabled");

  return async (req, res, parsedBody) => {
    deps.active.active++;
    const traceId = randomUUID();
    try {
      const { original, mounted, framework: mountedByFramework } = pathOf(req);
      if (original !== path && mounted !== path && !(mountedByFramework && mounted === "/")) {
        return send(res, 404, { error: "not found" });
      }
      if (req.method !== "POST") return send(res, 405, { error: "method not allowed" }, { allow: "POST" });
      if (!originAllowed(req, allowedOrigins)) {
        deps.metrics.inc("mcp_gateway_http_rejected_total", { reason: "origin" });
        return send(res, 403, rpcError(-32000, "Forbidden origin"));
      }

      let actor: Actor | null;
      if (opts.authenticate) {
        const addr = req.socket.remoteAddress ?? "unknown";
        actor = await opts.authenticate(req).catch(() => null);
        if (!actor) {
          deps.metrics.inc("mcp_gateway_http_rejected_total", { reason: "auth" });
          if (!failedAuth.take(addr)) return send(res, 429, { error: "too many failed attempts" }, { "retry-after": "60" });
          return send(res, 401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
        }
      } else {
        actor = { id: "anonymous", roles: [], auth: "none" };
      }

      if (deps.isDraining()) return send(res, 503, { error: "shutting down" }, { "retry-after": "5" });
      if (!limiter.take(actor.id)) {
        deps.metrics.inc("mcp_gateway_http_rejected_total", { reason: "rate_limit" });
        return send(res, 429, { error: "rate limited" }, { "retry-after": "10" });
      }
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return send(res, 415, { error: "content-type must be application/json" });
      }

      // Express passes `next` as the third argument when the handler is used directly, so only
      // objects are accepted as a pre-parsed body.
      const supplied = parsedBody !== null && typeof parsedBody === "object" ? parsedBody : undefined;
      const framework = (req as IncomingMessage & { body?: unknown }).body;
      const body = supplied ?? (framework !== undefined && framework !== null && typeof framework === "object" ? framework : await readJson(req, maxBody));

      const aborted = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) aborted.abort();
      });
      const server = deps.buildServer(actor, () => aborted.signal);
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, rpcError(err.status === 400 ? -32700 : -32000, err.message));
      log("error", "http handler failure", { traceId, error: err instanceof Error ? err.name : "error" });
      send(res, 500, rpcError(-32603, "Internal error"));
    } finally {
      deps.active.active--;
    }
  };
}
