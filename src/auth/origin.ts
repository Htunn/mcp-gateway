import type { IncomingMessage } from "node:http";

/** Absent Origin is allowed (non-browser clients); a present Origin must be allow-listed (SDR-001). */
export function originAllowed(req: IncomingMessage, allowed: readonly string[]): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (typeof origin !== "string") return false;
  const norm = origin.toLowerCase().replace(/\/$/, "");
  return allowed.some((a) => a.toLowerCase().replace(/\/$/, "") === norm);
}
