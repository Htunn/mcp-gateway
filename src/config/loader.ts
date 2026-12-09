import { readFileSync, statSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { bearerAuthenticator, parseTokenList, type Authenticator } from "../auth/authenticator.js";
import { jwtAuthenticator } from "../auth/jwt.js";
import { createCliAdapter } from "../adapters/cli-adapter.js";
import { createHttpAdapter } from "../adapters/http-adapter.js";
import type { LegacyAdapter } from "../adapters/base.js";
import { extractSlots, type BodyEncoding } from "../adapters/template.js";
import { ConfigError } from "../core/errors.js";
import { createMcpGateway } from "../core/gateway.js";
import type { GatewayPolicyConfig, HttpOptions, LegacyToolDefinition, McpGateway } from "../core/types.js";
import { webhookApprover } from "../policies/hitl-gate.js";
import { FileAuditSink } from "../telemetry/audit-logger.js";
import { log } from "../util/log.js";
import { manifestSchema, type Manifest, type ManifestTool } from "./manifest-schema.js";
import { compileObject } from "./schema-compiler.js";

export const MAX_MANIFEST_BYTES = 256 * 1024;
const SKIP_INTERPOLATION = new Set(["inputSchema", "bodyTemplate", "description", "patterns", "pattern", "regex"]);
const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export interface LoadOptions {
  env?: NodeJS.ProcessEnv;
}

export interface BuildOptions extends LoadOptions {
  /** CLI --allow-write */
  allowWrite?: boolean;
  /** CLI --insecure-no-auth */
  insecureNoAuth?: boolean;
  /** CLI --insecure-skip-tls-verify */
  insecureSkipTlsVerify?: boolean;
}

function interpolate(node: unknown, env: NodeJS.ProcessEnv, path: string): unknown {
  if (typeof node === "string") {
    return node.replace(ENV_REF, (_m, name: string) => {
      const v = env[name];
      if (v === undefined || v === "") throw new ConfigError(path || "manifest", `environment variable ${name} is not set`);
      return v;
    });
  }
  if (Array.isArray(node)) return node.map((n, i) => interpolate(n, env, `${path}[${i}]`));
  if (node && typeof node === "object") {
    return Object.fromEntries(
      Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, SKIP_INTERPOLATION.has(k) ? v : interpolate(v, env, path ? `${path}.${k}` : k)]),
    );
  }
  return node;
}

/** Reads, parses (safe YAML, size and alias limits), resolves ${ENV} and validates. Throws ConfigError. */
export function loadManifest(file: string, opts: LoadOptions = {}): Manifest {
  const env = opts.env ?? process.env;
  let text: string;
  try {
    const st = statSync(file);
    if (st.size > MAX_MANIFEST_BYTES) throw new ConfigError(file, `manifest exceeds ${MAX_MANIFEST_BYTES} bytes`);
    if (process.platform !== "win32" && (st.mode & 0o027) !== 0) {
      log("warn", "manifest file is writable by group or accessible by others; use mode 0640 or stricter", { file });
    }
    text = readFileSync(file, "utf8");
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError(file, "cannot read manifest file");
  }
  return parseManifest(text, env);
}

export function parseManifest(text: string, env: NodeJS.ProcessEnv = process.env): Manifest {
  if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) throw new ConfigError("manifest", `exceeds ${MAX_MANIFEST_BYTES} bytes`);
  let raw: unknown;
  try {
    raw = parseYaml(text, { maxAliasCount: 100, prettyErrors: false, uniqueKeys: true });
  } catch (e) {
    const msg = e instanceof Error ? (e.message.split("\n")[0] ?? "invalid YAML") : "invalid YAML";
    throw new ConfigError("manifest", `invalid YAML: ${msg}`);
  }
  const resolved = interpolate(raw, env, "");
  const parsed = manifestSchema.safeParse(resolved);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue ? issue.path.map(String).join(".") || "manifest" : "manifest";
    const more = parsed.error.issues.length > 1 ? ` (+${parsed.error.issues.length - 1} more)` : "";
    throw new ConfigError(path, `${issue?.message ?? "invalid"}${more}`);
  }
  validateSemantics(parsed.data);
  return parsed.data;
}

function inferEncoding(t: string | undefined): BodyEncoding {
  const s = (t ?? "").trimStart();
  if (s === "") return "none";
  if (s.startsWith("<")) return "xml";
  if (s.startsWith("{") || s.startsWith("[")) return "json";
  return "form";
}

function validateSemantics(m: Manifest): void {
  const names = new Set<string>();
  m.tools.forEach((t, i) => {
    const p = `tools[${i}](${t.name})`;
    if (names.has(t.name)) throw new ConfigError(p, "duplicate tool name");
    names.add(t.name);
    if (t.approval === "none" && t.risk !== "write") throw new ConfigError(`${p}.approval`, '"none" is only valid for risk "write"');
    const declared = new Set(Object.keys(t.inputSchema));
    const check = (label: string, template: string | undefined) => {
      for (const slot of extractSlots(template ?? "")) {
        if (!declared.has(slot)) throw new ConfigError(`${p}.${label}`, `template slot {{${slot}}} is not declared in inputSchema`);
      }
    };
    const a = t.adapter;
    if (a.type === "http") {
      const authority = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(a.url)?.[0] ?? "";
      if (authority === "" || authority.includes("{{")) throw new ConfigError(`${p}.adapter.url`, "scheme, host and port must be static");
      let base: URL;
      try {
        base = new URL(a.url.replace(/\{\{[^}]*\}\}/g, "x"));
      } catch {
        throw new ConfigError(`${p}.adapter.url`, "invalid URL");
      }
      if (base.protocol !== "http:" && base.protocol !== "https:") throw new ConfigError(`${p}.adapter.url`, "must be http or https");
      const port = base.port || (base.protocol === "https:" ? "443" : "80");
      const key = `${base.hostname.toLowerCase()}:${port}`;
      if (!a.allowedHosts.some((h) => h.toLowerCase() === key)) {
        throw new ConfigError(`${p}.adapter.allowedHosts`, `must include ${key}`);
      }
      check("adapter.url", a.url);
      check("adapter.bodyTemplate", a.bodyTemplate);
      const enc = a.bodyEncoding ?? inferEncoding(a.bodyTemplate);
      if (enc === "json" && a.bodyTemplate) {
        try {
          JSON.parse(a.bodyTemplate);
        } catch {
          throw new ConfigError(`${p}.adapter.bodyTemplate`, "bodyEncoding json requires a valid JSON template");
        }
      }
    } else {
      if (!a.command.startsWith("/")) throw new ConfigError(`${p}.adapter.command`, "must be an absolute path");
      a.args.forEach((arg, j) => check(`adapter.args[${j}]`, arg));
    }
  });
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || host === "[::1]" || /^127\./.test(host);
}

export interface BuiltGateway {
  gateway: McpGateway;
  manifest: Manifest;
  /** Present for the http transport. */
  httpOptions?: HttpOptions;
}

function buildAdapter(t: ManifestTool, defaultTimeout: number, insecureTls: boolean): LegacyAdapter {
  const a = t.adapter;
  const timeoutMs = a.timeoutMs ?? t.timeoutMs ?? defaultTimeout;
  if (a.type === "http") {
    return createHttpAdapter({
      method: a.method,
      url: a.url,
      allowedHosts: a.allowedHosts,
      ...(a.headers ? { headers: a.headers } : {}),
      ...(a.bodyTemplate !== undefined ? { bodyTemplate: a.bodyTemplate } : {}),
      bodyEncoding: a.bodyEncoding ?? inferEncoding(a.bodyTemplate),
      timeoutMs,
      insecureSkipTlsVerify: insecureTls,
    });
  }
  const allowDash = Object.entries(t.inputSchema).filter(([, p]) => p.allowLeadingDash).map(([n]) => n);
  return createCliAdapter({
    command: a.command,
    args: a.args,
    env: a.env.length > 0 ? a.env : ["PATH"],
    ...(a.cwd ? { cwd: a.cwd } : {}),
    timeoutMs,
    allowLeadingDash: allowDash,
  });
}

function buildAuth(m: Manifest, opts: BuildOptions, env: NodeJS.ProcessEnv): Authenticator | undefined {
  const auth = m.server.auth;
  if (!auth || auth.type === "none") {
    if (!opts.insecureNoAuth) {
      throw new ConfigError("server.auth", "authentication is required for the http transport; configure bearer or jwt, or pass --insecure-no-auth for loopback development");
    }
    if (!isLoopback(m.server.host)) {
      throw new ConfigError("server.host", "--insecure-no-auth is only allowed when bound to a loopback address");
    }
    return undefined;
  }
  if (auth.type === "bearer") {
    const raw = env[auth.tokensEnv];
    if (!raw) throw new ConfigError("server.auth.tokensEnv", `environment variable ${auth.tokensEnv} is not set`);
    return bearerAuthenticator(parseTokenList(raw, auth.tokensEnv));
  }
  const secret = auth.secretEnv ? env[auth.secretEnv] : undefined;
  if (auth.secretEnv && !secret) throw new ConfigError("server.auth.secretEnv", `environment variable ${auth.secretEnv} is not set`);
  return jwtAuthenticator({
    issuer: auth.issuer,
    audience: auth.audience,
    ...(secret ? { secret } : {}),
    ...(auth.jwksUri ? { jwksUri: auth.jwksUri } : {}),
    ...(auth.algorithms ? { algorithms: auth.algorithms } : {}),
    ...(auth.rolesClaim ? { rolesClaim: auth.rolesClaim } : {}),
  });
}

/** Turns a validated manifest into a gateway ready to serve (tools registered, audit opened, auth resolved). */
export async function buildGateway(manifest: Manifest, opts: BuildOptions = {}): Promise<BuiltGateway> {
  const env = opts.env ?? process.env;
  const p = manifest.policies;

  let authenticator: Authenticator | undefined;
  if (manifest.server.transport === "http") authenticator = buildAuth(manifest, opts, env);

  const extraDecisions: string[] = [];
  if (opts.allowWrite) extraDecisions.push("cli_allow_write");
  if (opts.insecureNoAuth && manifest.server.transport === "http" && !authenticator) extraDecisions.push("insecure_no_auth");
  if (opts.insecureSkipTlsVerify) extraDecisions.push("insecure_tls");
  if (p.redaction.enabled === false) extraDecisions.push("redaction:disabled");

  let sink: FileAuditSink | undefined;
  if (p.audit.jsonlPath) {
    sink = new FileAuditSink(p.audit.jsonlPath, {
      ...(p.audit.maxFileBytes ? { maxFileBytes: p.audit.maxFileBytes } : {}),
      ...(p.audit.maxFiles ? { maxFiles: p.audit.maxFiles } : {}),
    });
    try {
      await sink.init();
    } catch {
      throw new ConfigError("policies.audit.jsonlPath", "audit file cannot be opened for appending");
    }
  }

  let onApprovalRequired: GatewayPolicyConfig["onApprovalRequired"];
  if (p.approval) {
    const secret = env[p.approval.secretEnv];
    if (!secret) throw new ConfigError("policies.approval.secretEnv", `environment variable ${p.approval.secretEnv} is not set`);
    onApprovalRequired = webhookApprover({ url: p.approval.url, secret, ...(p.approval.timeoutMs ? { timeoutMs: p.approval.timeoutMs } : {}) });
  }

  const policy: GatewayPolicyConfig = {
    readOnlyMode: opts.allowWrite ? false : p.readOnlyMode,
    maxOutputChars: p.maxOutputChars,
    approvalTimeoutMs: p.approvalTimeoutMs,
    defaultToolTimeoutMs: p.defaultToolTimeoutMs,
    maxConcurrent: p.maxConcurrent,
    redaction: {
      enabled: p.redaction.enabled,
      jsonFields: p.redaction.jsonFields,
      patterns: p.redaction.patterns.map((x) => ({
        name: x.name,
        regex: new RegExp(x.regex, x.flags ?? ""),
        ...(x.replacement !== undefined ? { replacement: x.replacement } : {}),
      })),
    },
    audit: { redactArgs: p.audit.redactArgs, ...(sink ? { sink } : {}) },
    extraDecisions,
    ...(onApprovalRequired ? { onApprovalRequired } : {}),
  };

  const gateway = createMcpGateway({ name: manifest.server.name, version: manifest.server.version }, policy);
  manifest.tools.forEach((t, i) => {
    const adapter = buildAdapter(t, p.defaultToolTimeoutMs, opts.insecureSkipTlsVerify === true);
    const def: LegacyToolDefinition = {
      name: t.name,
      description: t.description,
      risk: t.risk,
      inputSchema: compileObject(t.inputSchema, `tools[${i}].inputSchema`),
      ...(t.allowedRoles ? { allowedRoles: t.allowedRoles } : {}),
      ...(t.approval ? { approval: t.approval } : {}),
      ...(t.timeoutMs ? { timeoutMs: t.timeoutMs } : {}),
      ...(t.outputFields ? { outputFields: t.outputFields } : {}),
      execute: (args, ctx) => adapter.execute(args as Record<string, unknown>, ctx),
    };
    gateway.registerTool(def);
  });

  const built: BuiltGateway = { gateway, manifest };
  if (manifest.server.transport === "http") {
    built.httpOptions = {
      path: manifest.server.path,
      allowedOrigins: manifest.server.allowedOrigins,
      maxBodyBytes: manifest.server.maxBodyBytes,
      rateLimit: { perActorPerMinute: manifest.server.rateLimitPerMinute },
      ...(authenticator ? { authenticate: authenticator } : { insecureNoAuth: true }),
    };
  }
  return built;
}
