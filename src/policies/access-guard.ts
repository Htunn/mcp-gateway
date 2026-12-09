import { GatewayError } from "../core/errors.js";
import type { Actor, LegacyToolDefinition } from "../core/types.js";

/** Tools without allowedRoles are callable by any authenticated actor (SDR-001). */
export function isRoleAllowed(tool: Pick<LegacyToolDefinition, "allowedRoles">, actor: Actor): boolean {
  if (!tool.allowedRoles || tool.allowedRoles.length === 0) return true;
  return tool.allowedRoles.some((r) => actor.roles.includes(r));
}

export function assertRole(tool: Pick<LegacyToolDefinition, "allowedRoles">, actor: Actor): void {
  if (!isRoleAllowed(tool, actor)) throw new GatewayError("FORBIDDEN", `actor lacks role for tool`, "rbac:denied");
}

export function assertWritable(tool: Pick<LegacyToolDefinition, "risk">, readOnlyMode: boolean): void {
  if (readOnlyMode && tool.risk !== "read") {
    throw new GatewayError("POLICY_READ_ONLY_VIOLATION", undefined, "read_only:denied");
  }
}

export function isMutating(tool: Pick<LegacyToolDefinition, "risk">): boolean {
  return tool.risk !== "read";
}

/** OQ-1: destructive always needs approval; write needs it unless the tool opts out explicitly. */
export function needsApproval(tool: Pick<LegacyToolDefinition, "risk" | "approval">): boolean {
  if (tool.risk === "read") return false;
  if (tool.risk === "destructive") return true;
  return tool.approval !== "none";
}
