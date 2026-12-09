import type { AuditInput } from "../core/types.js";

interface SpanLike {
  setAttribute(key: string, value: string | number | boolean): void;
  setStatus(status: { code: number; message?: string }): void;
  end(): void;
}
interface TracerLike {
  startSpan(name: string): SpanLike;
}

let tracerPromise: Promise<TracerLike | null> | undefined;

function loadTracer(): Promise<TracerLike | null> {
  tracerPromise ??= import("@opentelemetry/api")
    .then((api) => api.trace.getTracer("@htunn/mcp-gateway") as unknown as TracerLike)
    .catch(() => null);
  return tracerPromise;
}

/** Emits one span per tool call when the optional @opentelemetry/api peer is installed. Never throws. */
export async function emitSpan(rec: AuditInput, startedAtMs: number): Promise<void> {
  try {
    const tracer = await loadTracer();
    if (!tracer) return;
    const span = tracer.startSpan(`mcp.tool ${rec.toolName}`);
    span.setAttribute("mcp.tool", rec.toolName);
    span.setAttribute("mcp.risk", rec.risk);
    span.setAttribute("mcp.actor", rec.actor);
    span.setAttribute("mcp.status", rec.status);
    span.setAttribute("mcp.trace_id", rec.traceId);
    span.setAttribute("mcp.latency_ms", rec.latencyMs ?? Date.now() - startedAtMs);
    if (rec.code) span.setAttribute("mcp.error_code", rec.code);
    span.setAttribute("mcp.policy_decisions", rec.policyDecisions.join(","));
    if (rec.status !== "ok") span.setStatus({ code: 2, message: rec.code ?? rec.status });
    span.end();
  } catch {
    // telemetry must never affect a tool call
  }
}
