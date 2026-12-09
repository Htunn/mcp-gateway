export type ErrorCode =
  | "TOOL_NOT_FOUND"
  | "FORBIDDEN"
  | "INVALID_ARGUMENTS"
  | "POLICY_READ_ONLY_VIOLATION"
  | "APPROVAL_DENIED"
  | "AUDIT_UNAVAILABLE"
  | "RATE_LIMITED"
  | "ADAPTER_TIMEOUT"
  | "ADAPTER_ERROR"
  | "INTERNAL_ERROR";

/** Fixed, client-safe messages. Nothing from a backend or stack ever reaches these strings. */
export const ERROR_MESSAGES: Readonly<Record<ErrorCode, string>> = {
  TOOL_NOT_FOUND: "The requested tool does not exist.",
  FORBIDDEN: "The caller is not permitted to use this tool.",
  INVALID_ARGUMENTS: "The tool arguments are invalid.",
  POLICY_READ_ONLY_VIOLATION: "The gateway is in read-only mode and this tool can change data.",
  APPROVAL_DENIED: "The operation was not approved.",
  AUDIT_UNAVAILABLE: "The operation was refused because it cannot be audited right now.",
  RATE_LIMITED: "Too many requests. Retry later.",
  ADAPTER_TIMEOUT: "The backend did not respond in time.",
  ADAPTER_ERROR: "The backend call failed.",
  INTERNAL_ERROR: "An internal error occurred.",
};

/**
 * Carries a stable code. `detail` is internal: it is written (redacted) to the audit record only
 * and is never returned to a client.
 */
export class GatewayError extends Error {
  readonly code: ErrorCode;
  readonly detail: string | undefined;
  /** Extra policy decision tag recorded in the audit trail, e.g. "approval:no_approver". */
  readonly decision: string | undefined;
  /** Argument field names (never values) that failed validation; safe to show to the client. */
  fields: string[] | undefined;

  constructor(code: ErrorCode, detail?: string, decision?: string) {
    super(ERROR_MESSAGES[code]);
    this.name = "GatewayError";
    this.code = code;
    this.detail = detail;
    this.decision = decision;
  }
}

export function toGatewayError(err: unknown): GatewayError {
  if (err instanceof GatewayError) return err;
  const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return new GatewayError("INTERNAL_ERROR", detail);
}

/** Raised for invalid configuration; the CLI maps it to exit code 2. Messages never contain secret values. */
export class ConfigError extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "ConfigError";
    this.path = path;
  }
}
