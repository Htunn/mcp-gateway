import { performance } from "node:perf_hooks";
import type { ZodObject } from "zod";
import { GatewayError, toGatewayError, ERROR_MESSAGES, type ErrorCode } from "./errors.js";
import type {
  Actor,
  ApprovalRequest,
  AuditInput,
  AuditSink,
  GatewayPolicyConfig,
  LegacyToolDefinition,
  RiskLevel,
} from "./types.js";
import { assertRole, assertWritable, isMutating, needsApproval } from "../policies/access-guard.js";
import { requestApproval } from "../policies/hitl-gate.js";
import { sanitizeOutput } from "../policies/output-limiter.js";
import type { Redactor } from "../policies/pii-redactor.js";
import { canonicalJson, sha256Hex } from "../util/canonical.js";
import { log } from "../util/log.js";
import type { Metrics } from "../telemetry/metrics.js";
import { emitSpan } from "../telemetry/otel.js";

export interface ToolEntry {
  def: LegacyToolDefinition;
  /** def.inputSchema with .strict() applied. */
  schema: ZodObject;
}

export interface ResolvedPolicy {
  readOnlyMode: boolean;
  maxOutputChars: number;
  approvalTimeoutMs: number;
  defaultToolTimeoutMs: number;
  maxConcurrent: number;
  redactArgs: boolean;
  failClosedForWrites: boolean;
  extraDecisions: string[];
  onApprovalRequired: GatewayPolicyConfig["onApprovalRequired"];
}

export interface PipelineDeps {
  tools: Map<string, ToolEntry>;
  policy: ResolvedPolicy;
  audit: AuditSink;
  redactor: Redactor;
  metrics: Metrics;
  inflight: { count: number };
}

export interface CallRequest {
  toolName: string;
  rawArgs: unknown;
  actor: Actor;
  traceId: string;
  signal: AbortSignal;
}

export interface CallOutcome {
  isError: boolean;
  text: string;
  structured?: Record<string, unknown>;
  code?: ErrorCode;
  traceId: string;
}

const SAFE_FIELD = /[^A-Za-z0-9_.[\]-]/g;

function fieldNames(issues: ReadonlyArray<{ path: PropertyKey[]; code: string; keys?: string[] }>): string[] {
  const names = new Set<string>();
  for (const issue of issues) {
    if (issue.code === "unrecognized_keys" && issue.keys) {
      for (const k of issue.keys) names.add([...issue.path, k].map(String).join("."));
    } else {
      names.add(issue.path.map(String).join(".") || "(root)");
    }
  }
  return [...names].slice(0, 20).map((n) => n.replace(SAFE_FIELD, "_").slice(0, 64));
}

function describeKeys(raw: unknown): string[] {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? Object.keys(raw).sort().slice(0, 50) : [];
}

function safeHash(value: unknown): string {
  try {
    return sha256Hex(canonicalJson(value));
  } catch {
    return sha256Hex("unhashable");
  }
}

/**
 * The only path from an MCP tools/call to a legacy system (ADR-001):
 * lookup+RBAC -> validation -> read/write gate -> approval -> audit intent -> execute ->
 * sanitise -> audit result. Every outcome, including every rejection, writes one result record.
 */
export async function runPipeline(deps: PipelineDeps, call: CallRequest): Promise<CallOutcome> {
  const { policy, audit, redactor, metrics } = deps;
  const started = performance.now();
  const decisions: string[] = [...policy.extraDecisions];
  let risk: RiskLevel | "unknown" = "unknown";
  let argsHash = safeHash(call.rawArgs);
  let validated: Record<string, unknown> | undefined;
  let approval: AuditInput["approval"];
  let outcome: CallOutcome;
  let failure: GatewayError | undefined;

  deps.inflight.count++;
  metrics.gauge("mcp_gateway_inflight", deps.inflight.count);
  try {
    if (deps.inflight.count > policy.maxConcurrent) {
      throw new GatewayError("RATE_LIMITED", "concurrency limit reached", "limit:concurrency");
    }
    const entry = deps.tools.get(call.toolName);
    if (!entry) throw new GatewayError("TOOL_NOT_FOUND", undefined, "lookup:not_found");
    const def = entry.def;
    risk = def.risk;
    assertRole(def, call.actor);
    decisions.push("rbac:allowed");

    const parsed = entry.schema.safeParse(call.rawArgs ?? {});
    if (!parsed.success) {
      const err = new GatewayError("INVALID_ARGUMENTS", "schema validation failed", "validation:failed");
      err.fields = fieldNames(parsed.error.issues as never);
      throw err;
    }
    validated = parsed.data as Record<string, unknown>;
    argsHash = safeHash(validated);
    decisions.push("validation:ok");

    assertWritable(def, policy.readOnlyMode);
    decisions.push(isMutating(def) ? "read_only:off" : "read_only:n/a");

    if (needsApproval(def)) {
      const req: ApprovalRequest = {
        toolName: def.name,
        argsHash,
        args: redactor.redactValue(validated),
        actor: call.actor,
        risk: def.risk,
        traceId: call.traceId,
      };
      const decision = await requestApproval(policy.onApprovalRequired, req, policy.approvalTimeoutMs);
      if (safeHash(validated) !== argsHash) throw new GatewayError("INTERNAL_ERROR", "arguments changed during approval");
      approval = {
        ...(decision.approver ? { approver: decision.approver } : {}),
        ...(decision.reason ? { reason: decision.reason.slice(0, 200) } : {}),
      };
      decisions.push("approval:granted");
      metrics.inc("mcp_gateway_approvals_total", { result: "granted" });
    } else if (isMutating(def)) {
      decisions.push("approval:none_configured_for_tool");
    }

    if (isMutating(def)) {
      if (!audit.durable && policy.failClosedForWrites) {
        throw new GatewayError("AUDIT_UNAVAILABLE", "no durable audit sink configured", "audit:no_sink");
      }
      try {
        await audit.write(
          baseRecord(call, def.risk, "intent", "pending", decisions, argsHash, call.rawArgs, policy, redactor, validated, approval),
          { sync: true },
        );
      } catch (e) {
        metrics.inc("mcp_gateway_audit_write_failures_total");
        throw new GatewayError("AUDIT_UNAVAILABLE", `intent write failed: ${e instanceof Error ? e.message : "error"}`, "audit:intent_failed");
      }
      decisions.push("audit:intent");
    }

    const raw = await execute(def, validated, call, policy.defaultToolTimeoutMs);
    const sanitized = (() => {
      try {
        return sanitizeOutput(raw, {
          redactor,
          maxOutputChars: policy.maxOutputChars,
          ...(def.outputFields ? { outputFields: def.outputFields } : {}),
        });
      } catch (e) {
        throw new GatewayError("INTERNAL_ERROR", `sanitise failed: ${e instanceof Error ? e.message : "error"}`);
      }
    })();
    if (sanitized.truncated) decisions.push("output:truncated");
    outcome = {
      isError: false,
      text: sanitized.text,
      ...(sanitized.structured ? { structured: sanitized.structured } : {}),
      traceId: call.traceId,
    };
  } catch (e) {
    failure = toGatewayError(e);
    if (failure.decision) decisions.push(failure.decision);
    if (failure.code === "APPROVAL_DENIED") metrics.inc("mcp_gateway_approvals_total", { result: "denied" });
    const fields = failure.fields && failure.fields.length > 0 ? ` Fields: ${failure.fields.join(", ")}.` : "";
    outcome = {
      isError: true,
      text: `${failure.code}: ${ERROR_MESSAGES[failure.code]}${fields}`,
      structured: { code: failure.code, traceId: call.traceId, ...(failure.fields ? { fields: failure.fields } : {}) },
      code: failure.code,
      traceId: call.traceId,
    };
  } finally {
    deps.inflight.count--;
    metrics.gauge("mcp_gateway_inflight", deps.inflight.count);
  }

  const latencyMs = Math.round((performance.now() - started) * 100) / 100;
  const status = failure ? (failure.code === "ADAPTER_ERROR" || failure.code === "ADAPTER_TIMEOUT" || failure.code === "INTERNAL_ERROR" ? "error" : "denied") : "ok";
  const resultRec: AuditInput = {
    ...baseRecord(call, risk === "unknown" ? "unknown" : risk, "result", status, decisions, argsHash, call.rawArgs, policy, redactor, validated, approval),
    latencyMs,
    ...(failure ? { code: failure.code } : {}),
    ...(failure?.detail ? { detail: redactor.redactText(failure.detail) } : {}),
  };
  try {
    await audit.write(resultRec, { sync: false });
  } catch (e) {
    metrics.inc("mcp_gateway_audit_write_failures_total");
    log("error", "audit result write failed", { traceId: call.traceId, tool: call.toolName, error: e instanceof Error ? e.name : "error" });
  }

  const toolLabel = deps.tools.has(call.toolName) ? call.toolName : "unknown";
  metrics.inc("mcp_gateway_calls_total", { tool: toolLabel, risk, status });
  metrics.observe("mcp_gateway_call_duration_seconds", latencyMs / 1000, { tool: toolLabel });
  if (failure) metrics.inc("mcp_gateway_policy_denials_total", { code: failure.code });
  void emitSpan(resultRec, Date.now() - latencyMs);

  return outcome;
}

function baseRecord(
  call: CallRequest,
  risk: RiskLevel | "unknown",
  phase: "intent" | "result",
  status: AuditInput["status"],
  decisions: string[],
  argsHash: string,
  rawArgs: unknown,
  policy: ResolvedPolicy,
  redactor: Redactor,
  validated: Record<string, unknown> | undefined,
  approval: AuditInput["approval"],
): AuditInput {
  return {
    phase,
    traceId: call.traceId,
    toolName: call.toolName.slice(0, 64),
    risk,
    actor: call.actor.id.slice(0, 200),
    auth: call.actor.auth,
    status,
    policyDecisions: [...decisions],
    argsHash,
    argKeys: describeKeys(rawArgs),
    ...(policy.redactArgs ? {} : { args: redactor.redactValue(validated ?? rawArgs ?? null) }),
    ...(approval ? { approval } : {}),
  };
}

async function execute(
  def: LegacyToolDefinition,
  args: Record<string, unknown>,
  call: CallRequest,
  defaultTimeoutMs: number,
): Promise<unknown> {
  const ac = new AbortController();
  const timeoutMs = def.timeoutMs ?? defaultTimeoutMs;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);
  const onParent = () => ac.abort();
  if (call.signal.aborted) ac.abort();
  else call.signal.addEventListener("abort", onParent, { once: true });

  const aborted = new Promise<never>((_, reject) => {
    ac.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  aborted.catch(() => undefined);

  try {
    const run = Promise.resolve().then(() => def.execute(args, { traceId: call.traceId, actor: call.actor, signal: ac.signal, toolName: def.name }));
    run.catch(() => undefined);
    return await Promise.race([run, aborted]);
  } catch (e) {
    if (timedOut) throw new GatewayError("ADAPTER_TIMEOUT", `timed out after ${timeoutMs}ms`);
    if (e instanceof GatewayError) throw e;
    throw new GatewayError("ADAPTER_ERROR", e instanceof Error ? `${e.name}: ${e.message}` : String(e));
  } finally {
    clearTimeout(timer);
    call.signal.removeEventListener("abort", onParent);
  }
}
