import { GatewayError } from "../core/errors.js";
import type { ExecutionContext } from "../core/types.js";
import { HTTP_MAX_RESPONSE_BYTES, type LegacyAdapter } from "./base.js";
import { httpRequest } from "./net-guard.js";
import { renderBody, renderUrl, type BodyEncoding } from "./template.js";

export interface HttpAdapterConfig {
  method: string;
  url: string;
  allowedHosts: string[];
  headers?: Record<string, string>;
  bodyTemplate?: string;
  bodyEncoding?: BodyEncoding;
  timeoutMs: number;
  maxResponseBytes?: number;
  /** Global --insecure-skip-tls-verify; the pipeline records it in every audit record. */
  insecureSkipTlsVerify?: boolean;
}

export function createHttpAdapter(cfg: HttpAdapterConfig): LegacyAdapter {
  return {
    type: "http",
    async execute(args: Record<string, unknown>, ctx: ExecutionContext): Promise<unknown> {
      const url = renderUrl(cfg.url, args);
      const body = renderBody(cfg.bodyTemplate, args, cfg.bodyEncoding ?? "none");
      const res = await httpRequest({
        url,
        method: cfg.method,
        ...(cfg.headers ? { headers: cfg.headers } : {}),
        ...(body !== undefined ? { body } : {}),
        allowedHosts: cfg.allowedHosts,
        timeoutMs: cfg.timeoutMs,
        maxBytes: cfg.maxResponseBytes ?? HTTP_MAX_RESPONSE_BYTES,
        signal: ctx.signal,
        rejectUnauthorized: cfg.insecureSkipTlsVerify !== true,
      });
      if (res.status < 200 || res.status >= 300) {
        throw new GatewayError("ADAPTER_ERROR", `backend returned HTTP ${res.status}: ${res.body.slice(0, 300)}`);
      }
      return res.body;
    },
  };
}
