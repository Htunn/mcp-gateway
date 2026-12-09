import { createHmac } from "node:crypto";
import { GatewayError } from "../core/errors.js";
import type { ApprovalDecision, ApprovalRequest } from "../core/types.js";
import { httpRequest } from "../adapters/net-guard.js";

export type ApprovalHook = (req: ApprovalRequest) => Promise<ApprovalDecision>;

/**
 * Asks the approver and fails closed: no hook, a throw, a malformed answer, or a timeout all
 * mean "denied". The hook gets a copy so it cannot alter the arguments that will be executed.
 */
export async function requestApproval(
  hook: ApprovalHook | undefined,
  req: ApprovalRequest,
  timeoutMs: number,
): Promise<ApprovalDecision> {
  if (!hook) throw new GatewayError("APPROVAL_DENIED", "no approver configured", "approval:no_approver");
  let timer: NodeJS.Timeout | undefined;
  try {
    const decision = await Promise.race([
      hook(structuredClone(req)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new GatewayError("APPROVAL_DENIED", "approval timed out", "approval:timeout")), timeoutMs);
        timer.unref();
      }),
    ]);
    if (!decision || decision.approved !== true) {
      const reason = typeof decision?.reason === "string" ? decision.reason.slice(0, 200) : undefined;
      throw new GatewayError("APPROVAL_DENIED", reason ? `denied: ${reason}` : "denied", "approval:denied");
    }
    return decision;
  } catch (err) {
    if (err instanceof GatewayError && err.code === "APPROVAL_DENIED") throw err;
    const why = err instanceof GatewayError ? err.code : err instanceof Error ? err.name : "error";
    throw new GatewayError("APPROVAL_DENIED", `approver failed: ${why}`, "approval:error");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface WebhookApproverOptions {
  url: string;
  /** HMAC-SHA256 key; the signature is sent as X-MCP-Signature: sha256=<hex> over "<timestamp>.<body>". */
  secret: string;
  timeoutMs?: number;
}

/** Posts the (redacted) request to a webhook. The endpoint must answer JSON { approved, reason?, approver? }. */
export function webhookApprover(opts: WebhookApproverOptions): ApprovalHook {
  const target = new URL(opts.url);
  const host = target.port ? target.host : `${target.hostname}:${target.protocol === "https:" ? 443 : 80}`;
  return async (req) => {
    const body = JSON.stringify(req);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", opts.secret).update(`${ts}.${body}`).digest("hex");
    const res = await httpRequest({
      url: target,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mcp-timestamp": ts,
        "x-mcp-signature": `sha256=${sig}`,
      },
      body,
      allowedHosts: [host],
      timeoutMs: opts.timeoutMs ?? 30_000,
      maxBytes: 64 * 1024,
    });
    if (res.status !== 200) return { approved: false, reason: `approver returned ${res.status}` };
    try {
      const parsed = JSON.parse(res.body) as ApprovalDecision;
      return { approved: parsed.approved === true, ...(parsed.reason ? { reason: String(parsed.reason) } : {}), ...(parsed.approver ? { approver: String(parsed.approver) } : {}) };
    } catch {
      return { approved: false, reason: "approver returned invalid JSON" };
    }
  };
}
