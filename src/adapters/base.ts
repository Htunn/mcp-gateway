import type { ExecutionContext } from "../core/types.js";

/** An adapter turns validated tool arguments into one call against a legacy system. */
export interface LegacyAdapter {
  readonly type: "http" | "cli" | "function";
  execute(args: Record<string, unknown>, ctx: ExecutionContext): Promise<unknown>;
}

export const DEFAULT_TOOL_TIMEOUT_MS = 15_000;
export const HTTP_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const CLI_MAX_OUTPUT_BYTES = 1024 * 1024;
