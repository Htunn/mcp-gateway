import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { buildGateway, loadManifest } from "./config/loader.js";
import { ConfigError } from "./core/errors.js";
import { createHealthServer } from "./transports/health.js";
import { verifyAuditChain } from "./telemetry/audit-verify.js";
import { log, setLogLevel, type LogLevel } from "./util/log.js";

const USAGE = `Usage:
  mcp-gateway --config <gateway.yaml> [options]
  mcp-gateway audit-verify <audit.jsonl...> [--report-orphans]

Options:
  -c, --config <file>            Manifest to load (required)
      --allow-write              Turn read-only mode off (overrides the manifest; recorded in the audit log)
      --insecure-no-auth         Allow the http transport without authentication (loopback bind only)
      --insecure-skip-tls-verify Skip TLS certificate verification for backends (recorded in the audit log)
      --validate                 Load and validate the manifest, then exit
      --log-level <level>        debug | info | warn | error (default info)
      --report-orphans           With audit-verify: list intent records without a result
  -h, --help                     Show this help
  -v, --version                  Show the version

Exit codes: 0 ok, 1 runtime failure, 2 configuration error.
`;

export interface CliHandle {
  /** Set when the process should exit immediately. */
  code?: number;
  /** Stops accepting work, drains, flushes audit. */
  shutdown?: () => Promise<void>;
  httpServer?: Server;
  healthServer?: Server;
}

function out(s: string): void {
  process.stdout.write(`${s}\n`);
}
function err(s: string): void {
  process.stderr.write(`${s}\n`);
}

export async function run(argv: string[], env: NodeJS.ProcessEnv = process.env, version = "0.1.0"): Promise<CliHandle> {
  let values: ReturnType<typeof parseArgs>["values"];
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: "string", short: "c" },
        "allow-write": { type: "boolean" },
        "insecure-no-auth": { type: "boolean" },
        "insecure-skip-tls-verify": { type: "boolean" },
        validate: { type: "boolean" },
        "log-level": { type: "string" },
        "report-orphans": { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    }));
  } catch (e) {
    err(`${e instanceof Error ? e.message : "invalid arguments"}\n\n${USAGE}`);
    return { code: 2 };
  }

  if (values.help) {
    out(USAGE);
    return { code: 0 };
  }
  if (values.version) {
    out(version);
    return { code: 0 };
  }
  const level = values["log-level"];
  if (typeof level === "string") {
    if (!["debug", "info", "warn", "error"].includes(level)) {
      err("--log-level must be debug, info, warn or error");
      return { code: 2 };
    }
    setLogLevel(level as LogLevel);
  }

  if (positionals[0] === "audit-verify") {
    const files = positionals.slice(1);
    if (files.length === 0) {
      err("audit-verify needs at least one file (oldest first)");
      return { code: 2 };
    }
    try {
      const res = await verifyAuditChain(files);
      if (!res.ok) {
        err(`audit verification FAILED at seq ${res.seq} (line ${res.line}): ${res.reason}`);
        return { code: 1 };
      }
      out(`audit verification ok: ${res.records} records, last seq ${res.lastSeq}`);
      if (values["report-orphans"]) {
        out(res.orphans.length ? `orphaned intents (no result): ${res.orphans.join(", ")}` : "no orphaned intents");
      }
      return { code: 0 };
    } catch {
      err("audit verification failed: cannot read file");
      return { code: 1 };
    }
  }
  if (positionals.length > 0) {
    err(`unknown command: ${positionals[0]}\n\n${USAGE}`);
    return { code: 2 };
  }

  const config = values.config;
  if (typeof config !== "string") {
    err(`--config is required\n\n${USAGE}`);
    return { code: 2 };
  }

  let built;
  try {
    const manifest = loadManifest(config, { env });
    built = await buildGateway(manifest, {
      env,
      allowWrite: values["allow-write"] === true,
      insecureNoAuth: values["insecure-no-auth"] === true,
      insecureSkipTlsVerify: values["insecure-skip-tls-verify"] === true,
    });
  } catch (e) {
    if (e instanceof ConfigError) {
      err(`configuration error: ${e.message}`);
      return { code: 2 };
    }
    err("startup failed");
    log("error", "startup failure", { error: e instanceof Error ? e.name : "error" });
    return { code: 1 };
  }

  const { gateway, manifest, httpOptions } = built;
  if (values.validate) {
    await gateway.close({ drainMs: 0 });
    out("configuration ok");
    return { code: 0 };
  }

  const handle: CliHandle = {};
  const drainMs = manifest.server.drainMs;
  let stopping: Promise<void> | undefined;
  const closeServer = (s: Server | undefined) =>
    new Promise<void>((resolve) => {
      if (!s?.listening) return resolve();
      s.close(() => resolve());
      s.closeIdleConnections();
    });
  handle.shutdown = () => {
    stopping ??= (async () => {
      await gateway.close({ drainMs });
      await closeServer(handle.httpServer);
      await closeServer(handle.healthServer);
    })();
    return stopping;
  };

  if (manifest.server.transport === "stdio") {
    await gateway.connectStdio({ roles: manifest.server.stdioRoles });
    log("info", "mcp-gateway started", { transport: "stdio", tools: manifest.tools.length, readOnlyMode: manifest.policies.readOnlyMode && values["allow-write"] !== true });
    process.stdin.once("end", () => void handle.shutdown?.().then(() => process.exit(0)));
    return handle;
  }

  const httpServer = createServer(gateway.handler(httpOptions));
  httpServer.requestTimeout = 60_000;
  httpServer.headersTimeout = 15_000;
  handle.httpServer = httpServer;
  try {
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(manifest.server.port, manifest.server.host, () => resolve());
    });
    if (manifest.server.healthPort > 0 && manifest.server.healthPort !== manifest.server.port) {
      const health = createHealthServer(gateway);
      handle.healthServer = health;
      await new Promise<void>((resolve, reject) => {
        health.once("error", reject);
        health.listen(manifest.server.healthPort, manifest.server.healthHost, () => resolve());
      });
    }
  } catch (e) {
    err(`cannot listen: ${e instanceof Error ? (e as NodeJS.ErrnoException).code ?? e.name : "error"}`);
    await handle.shutdown();
    return { code: 1 };
  }
  const addr = httpServer.address() as AddressInfo;
  if (!["127.0.0.1", "::1", "localhost"].includes(manifest.server.host)) {
    log("warn", "listening on a non-loopback address over plain HTTP; terminate TLS in front of the gateway");
  }
  log("info", "mcp-gateway started", {
    transport: "http",
    host: addr.address,
    port: addr.port,
    tools: manifest.tools.length,
    readOnlyMode: manifest.policies.readOnlyMode && values["allow-write"] !== true,
    auth: httpOptions?.authenticate ? manifest.server.auth?.type : "none",
  });
  return handle;
}
