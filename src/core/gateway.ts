import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { toJSONSchema, type z, type ZodObject } from "zod";
import { FileAuditSink, NullAuditSink } from "../telemetry/audit-logger.js";
import { Metrics } from "../telemetry/metrics.js";
import { isRoleAllowed } from "../policies/access-guard.js";
import { Redactor } from "../policies/pii-redactor.js";
import { createHttpHandler } from "../transports/http.js";
import { log } from "../util/log.js";
import { ConfigError } from "./errors.js";
import { runPipeline, type PipelineDeps, type ToolEntry } from "./pipeline.js";
import type {
  Actor,
  AuditSink,
  GatewayInfo,
  GatewayPolicyConfig,
  HttpOptions,
  LegacyToolDefinition,
  McpGateway,
  NodeHandler,
} from "./types.js";

const NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

function isZodObject(s: unknown): s is ZodObject {
  const def = (s as { _zod?: { def?: { type?: string } } } | undefined)?._zod?.def;
  return def?.type === "object" && typeof (s as { strict?: unknown }).strict === "function";
}

function validateDefinition(def: LegacyToolDefinition): ZodObject {
  if (!NAME.test(def.name)) throw new ConfigError(`tool.${def.name}`, "name must match /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/");
  if (!def.description || typeof def.description !== "string") throw new ConfigError(`tool.${def.name}`, "description is required");
  if (def.risk !== "read" && def.risk !== "write" && def.risk !== "destructive") {
    throw new ConfigError(`tool.${def.name}.risk`, 'must be "read", "write" or "destructive" (no default)');
  }
  if (def.approval === "none" && def.risk !== "write") {
    throw new ConfigError(`tool.${def.name}.approval`, '"none" is only valid for risk "write"');
  }
  if (typeof def.execute !== "function") throw new ConfigError(`tool.${def.name}.execute`, "must be a function");
  if (!isZodObject(def.inputSchema)) throw new ConfigError(`tool.${def.name}.inputSchema`, "must be a z.object(...)");
  if (def.outputFields && def.outputFields.some((f) => typeof f !== "string" || f === "")) {
    throw new ConfigError(`tool.${def.name}.outputFields`, "must be non-empty strings");
  }
  return def.inputSchema.strict();
}

export function createMcpGateway(info: GatewayInfo, policy: GatewayPolicyConfig = {}): McpGateway {
  const metrics = new Metrics();
  const redactor = new Redactor(policy.redaction);
  const auditCfg = policy.audit ?? {};
  let audit: AuditSink;
  if (auditCfg.sink) {
    audit = auditCfg.sink;
  } else if (auditCfg.jsonlPath) {
    audit = new FileAuditSink(auditCfg.jsonlPath, {
      ...(auditCfg.maxFileBytes !== undefined ? { maxFileBytes: auditCfg.maxFileBytes } : {}),
      ...(auditCfg.maxFiles !== undefined ? { maxFiles: auditCfg.maxFiles } : {}),
    });
  } else {
    audit = new NullAuditSink();
  }

  const readOnlyMode = policy.readOnlyMode !== false;
  if (!readOnlyMode && !audit.durable) {
    log("warn", "readOnlyMode is off but no durable audit sink is configured; mutating tools will be refused with AUDIT_UNAVAILABLE");
  }

  const tools = new Map<string, ToolEntry>();
  const jsonSchemas = new Map<string, Record<string, unknown>>();
  const inflight = { count: 0 };
  const deps: PipelineDeps = {
    tools,
    audit,
    redactor,
    metrics,
    inflight,
    policy: {
      readOnlyMode,
      maxOutputChars: policy.maxOutputChars ?? 16_000,
      approvalTimeoutMs: policy.approvalTimeoutMs ?? 60_000,
      defaultToolTimeoutMs: policy.defaultToolTimeoutMs ?? 15_000,
      maxConcurrent: policy.maxConcurrent ?? 16,
      redactArgs: auditCfg.redactArgs !== false,
      failClosedForWrites: true,
      extraDecisions: policy.extraDecisions ?? [],
      onApprovalRequired: policy.onApprovalRequired,
    },
  };

  let started = false;
  let draining = false;
  const http = { active: 0 };
  let stdioServer: Server | undefined;

  function buildServer(actor: Actor, requestSignal: () => AbortSignal | undefined): Server {
    const server = new Server({ name: info.name, version: info.version }, { capabilities: { tools: {} } });

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...tools.values()]
        .filter((t) => isRoleAllowed(t.def, actor))
        .map((t) => ({
          name: t.def.name,
          description: t.def.description,
          inputSchema: jsonSchemas.get(t.def.name) as { type: "object" },
          annotations: { readOnlyHint: t.def.risk === "read", destructiveHint: t.def.risk === "destructive" },
        })),
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const signals = [extra.signal, requestSignal()].filter((s): s is AbortSignal => s !== undefined);
      const out = await runPipeline(deps, {
        toolName: request.params.name,
        rawArgs: request.params.arguments,
        actor,
        traceId: randomUUID(),
        signal: AbortSignal.any(signals),
      });
      return {
        content: [{ type: "text" as const, text: out.text }],
        ...(out.structured ? { structuredContent: out.structured } : {}),
        ...(out.isError ? { isError: true } : {}),
      };
    });
    return server;
  }

  const gateway: McpGateway = {
    registerTool<TInput extends z.ZodTypeAny>(typed: LegacyToolDefinition<TInput>) {
      // The map stores the erased form; arguments are validated by the schema before execute runs.
      const def = typed as unknown as LegacyToolDefinition;
      if (started) throw new ConfigError(`tool.${def.name}`, "tools must be registered before the first request");
      const schema = validateDefinition(def);
      if (tools.has(def.name)) throw new ConfigError(`tool.${def.name}`, "duplicate tool name");
      tools.set(def.name, { def, schema });
      jsonSchemas.set(def.name, toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>);
    },

    handler(opts: HttpOptions = {}): NodeHandler {
      return createHttpHandler({
        opts,
        buildServer,
        isDraining: () => draining,
        markStarted: () => {
          started = true;
        },
        active: http,
        metrics,
      });
    },

    async connectStdio(actorOverride, io) {
      started = true;
      const actor: Actor = { id: "stdio", roles: [], auth: "stdio", ...actorOverride };
      stdioServer = buildServer(actor, () => undefined);
      await stdioServer.connect(new StdioServerTransport(io?.stdin, io?.stdout));
    },

    async close(opts = {}) {
      draining = true;
      const deadline = Date.now() + (opts.drainMs ?? 10_000);
      while ((http.active > 0 || inflight.count > 0) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      await stdioServer?.close().catch(() => undefined);
      await audit.close();
    },

    readiness() {
      const auditHealthy = audit.healthy();
      return { ready: !draining && auditHealthy, draining, auditHealthy };
    },

    metricsText() {
      return metrics.text();
    },
  };
  return gateway;
}
