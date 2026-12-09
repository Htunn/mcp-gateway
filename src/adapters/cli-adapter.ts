import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { ConfigError, GatewayError } from "../core/errors.js";
import type { ExecutionContext } from "../core/types.js";
import { CLI_MAX_OUTPUT_BYTES, type LegacyAdapter } from "./base.js";
import { renderArgs } from "./template.js";

export interface CliAdapterConfig {
  /** Absolute path; never resolved through PATH or a shell. */
  command: string;
  args: string[];
  /** Names of environment variables passed through. Default: PATH only. */
  env?: string[];
  cwd?: string;
  timeoutMs: number;
  maxOutputBytes?: number;
  allowLeadingDash?: string[];
}

/**
 * Runs a fixed binary with an argv array: no shell, scrubbed environment, output caps, and the
 * whole process group is killed on timeout or abort (SDR-002). `spawn` is used instead of
 * `execFile` because only `spawn` can start a new process group; both are shell-free.
 */
export function createCliAdapter(cfg: CliAdapterConfig): LegacyAdapter {
  if (!isAbsolute(cfg.command)) throw new ConfigError("adapter.command", "must be an absolute path");
  const allowDash = new Set(cfg.allowLeadingDash ?? []);
  const passEnv = cfg.env ?? ["PATH"];
  const maxBytes = cfg.maxOutputBytes ?? CLI_MAX_OUTPUT_BYTES;

  return {
    type: "cli",
    async execute(args: Record<string, unknown>, ctx: ExecutionContext): Promise<unknown> {
      const argv = renderArgs(cfg.args, args, allowDash);
      const env: NodeJS.ProcessEnv = {};
      for (const name of passEnv) {
        const v = process.env[name];
        if (v !== undefined) env[name] = v;
      }

      return new Promise<unknown>((resolve, reject) => {
        const child = spawn(cfg.command, argv, {
          shell: false,
          env,
          ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
          detached: true,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let settled = false;
        let timedOut = false;
        let overflow = false;
        const out: Buffer[] = [];
        let outBytes = 0;
        let errText = "";
        let errBytes = 0;

        const killGroup = () => {
          if (child.pid === undefined) return;
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // already exited
          }
        };
        const done = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ctx.signal.removeEventListener("abort", killGroup);
          fn();
        };

        const timer = setTimeout(() => {
          timedOut = true;
          killGroup();
        }, cfg.timeoutMs);
        timer.unref();
        if (ctx.signal.aborted) killGroup();
        else ctx.signal.addEventListener("abort", killGroup, { once: true });

        child.stdout.on("data", (c: Buffer) => {
          outBytes += c.length;
          if (outBytes > maxBytes) {
            overflow = true;
            killGroup();
            return;
          }
          out.push(c);
        });
        child.stderr.on("data", (c: Buffer) => {
          errBytes += c.length;
          if (errBytes <= maxBytes) errText += c.toString("utf8");
          else {
            overflow = true;
            killGroup();
          }
        });
        child.on("error", (e: NodeJS.ErrnoException) => done(() => reject(new GatewayError("ADAPTER_ERROR", `spawn failed (${e.code ?? "error"})`))));
        child.on("close", (code, signal) => {
          done(() => {
            if (timedOut) return reject(new GatewayError("ADAPTER_TIMEOUT", "process timed out"));
            if (overflow) return reject(new GatewayError("ADAPTER_ERROR", "process output exceeded cap"));
            if (code !== 0) {
              return reject(new GatewayError("ADAPTER_ERROR", `process exited ${code ?? signal}: ${errText.slice(0, 300)}`));
            }
            resolve(Buffer.concat(out).toString("utf8"));
          });
        });
      });
    },
  };
}
