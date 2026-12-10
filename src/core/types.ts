import type { IncomingMessage, ServerResponse } from "node:http";
import type { Readable, Writable } from "node:stream";
import type { z } from "zod";
import type { ErrorCode } from "./errors.js";

export type RiskLevel = "read" | "write" | "destructive";

export interface Actor {
  id: string;
  roles: string[];
  auth: "bearer" | "jwt" | "host" | "stdio" | "none";
}

export interface ExecutionContext {
  traceId: string;
  actor: Actor;
  /** Aborts on timeout, client disconnect or shutdown. Adapters must honour it. */
  signal: AbortSignal;
  toolName: string;
}

export interface LegacyToolDefinition<TInput extends z.ZodTypeAny = z.ZodTypeAny> {
  /** Must match /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/. */
  name: string;
  description: string;
  /** Required; there is no default. */
  risk: RiskLevel;
  /** Must be a z.object(); the gateway applies .strict() so unknown keys are rejected. */
  inputSchema: TInput;
  allowedRoles?: string[];
  /** "none" is valid only for risk "write". Destructive tools always need approval. */
  approval?: "required" | "none";
  timeoutMs?: number;
  /** Optional allow-list projection applied to the backend response before redaction. */
  outputFields?: string[];
  execute: (args: z.infer<TInput>, ctx: ExecutionContext) => Promise<unknown>;
}

export interface ApprovalRequest {
  toolName: string;
  /** SHA-256 of the canonical JSON of the validated arguments; an approval is valid for this call only. */
  argsHash: string;
  /** Arguments after redaction. */
  args: Record<string, unknown>;
  actor: Actor;
  risk: RiskLevel;
  traceId: string;
}

export interface ApprovalDecision {
  approved: boolean;
  reason?: string;
  approver?: string;
}

export interface RedactionPattern {
  name: string;
  regex: RegExp;
  replacement?: string;
}

export interface RedactionConfig {
  /** Default true. */
  enabled?: boolean;
  patterns?: RedactionPattern[];
  /** Key names (case-insensitive, any depth) whose values are replaced by [REDACTED]. */
  jsonFields?: string[];
}

export interface AuditRecord {
  schema: 1;
  seq: number;
  ts: string;
  phase: "intent" | "result";
  traceId: string;
  toolName: string;
  risk: RiskLevel | "unknown";
  actor: string;
  auth: Actor["auth"];
  status: "ok" | "denied" | "error" | "pending";
  code?: ErrorCode;
  latencyMs?: number;
  policyDecisions: string[];
  argsHash: string;
  argKeys: string[];
  args?: unknown;
  approval?: { approver?: string; reason?: string };
  detail?: string;
  prevHash: string;
  hash: string;
}

export type AuditInput = Omit<AuditRecord, "seq" | "prevHash" | "hash" | "schema" | "ts">;

export interface AuditSink {
  /** Rejects when the record could not be persisted. `sync` requests durability before resolving. */
  write(record: AuditInput, opts: { sync: boolean }): Promise<void>;
  /** False for sinks that cannot satisfy fail-closed guarantees (e.g. the no-op sink). */
  readonly durable: boolean;
  healthy(): boolean;
  close(): Promise<void>;
}

export interface AuditConfig {
  jsonlPath?: string;
  /** Default true: arguments are stored as a hash plus key names only. */
  redactArgs?: boolean;
  /** Default 100 MiB. */
  maxFileBytes?: number;
  /** Rotated files to keep. Default 10. */
  maxFiles?: number;
  /** Custom sink; takes precedence over jsonlPath. */
  sink?: AuditSink;
}

export interface GatewayPolicyConfig {
  /** Default true. */
  readOnlyMode?: boolean;
  /** Default 16000. */
  maxOutputChars?: number;
  /** Default 60000. */
  approvalTimeoutMs?: number;
  /** Default 15000. */
  defaultToolTimeoutMs?: number;
  /** Maximum concurrent tool calls per process. Default 16. */
  maxConcurrent?: number;
  redaction?: RedactionConfig;
  onApprovalRequired?: (req: ApprovalRequest) => Promise<ApprovalDecision>;
  audit?: AuditConfig;
  /** Extra decision tags added to every audit record (used by the CLI for flag overrides). */
  extraDecisions?: string[];
}

export interface HttpOptions {
  /** Default "/mcp". Requests whose mounted path is "/" are also accepted for framework mounting. */
  path?: string;
  /** Default []. A present Origin header that is not listed gets 403; an absent Origin is allowed. */
  allowedOrigins?: string[];
  /** Required unless insecureNoAuth is true. Return null for unauthenticated. */
  authenticate?: (req: IncomingMessage) => Promise<Actor | null>;
  insecureNoAuth?: boolean;
  /** Default 1 MiB. */
  maxBodyBytes?: number;
  /** Default: 60 requests per minute per actor. */
  rateLimit?: { perActorPerMinute: number };
}

export type NodeHandler = (req: IncomingMessage, res: ServerResponse, parsedBody?: unknown) => Promise<void>;

export interface GatewayInfo {
  name: string;
  version: string;
}

export interface McpGateway {
  /** Register before the first request. */
  registerTool<TInput extends z.ZodTypeAny>(def: LegacyToolDefinition<TInput>): void;
  handler(opts?: HttpOptions): NodeHandler;
  connectStdio(actor?: Partial<Actor>, io?: { stdin?: Readable; stdout?: Writable }): Promise<void>;
  /** Stops accepting requests, waits up to drainMs (default 10000) for in-flight calls, flushes audit. */
  close(opts?: { drainMs?: number }): Promise<void>;
  /** Liveness/readiness details used by the sidecar health endpoints. */
  readiness(): { ready: boolean; draining: boolean; auditHealthy: boolean };
  metricsText(): string;
}
