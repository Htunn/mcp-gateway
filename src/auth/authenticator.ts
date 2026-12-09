import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { ConfigError } from "../core/errors.js";
import type { Actor } from "../core/types.js";

export type Authenticator = (req: IncomingMessage) => Promise<Actor | null>;

export const MIN_TOKEN_BYTES = 32;

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

export function bearerToken(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (typeof h !== "string") return null;
  const m = /^Bearer\s+([^\s]+)$/i.exec(h);
  return m ? (m[1] as string) : null;
}

export interface StaticToken {
  label: string;
  token: string;
  roles?: string[];
}

/**
 * Static bearer tokens. Every configured token is compared (constant time, on fixed-length
 * digests) so response time does not reveal which token or how much of it matched.
 */
export function bearerAuthenticator(tokens: StaticToken[]): Authenticator {
  if (tokens.length === 0) throw new ConfigError("auth", "at least one bearer token is required");
  for (const t of tokens) {
    if (Buffer.byteLength(t.token) < MIN_TOKEN_BYTES) {
      throw new ConfigError(`auth.tokens.${t.label}`, `token must be at least ${MIN_TOKEN_BYTES} bytes`);
    }
  }
  const entries = tokens.map((t) => ({ ...t, hash: digest(t.token) }));
  return async (req) => {
    const presented = bearerToken(req);
    if (!presented) return null;
    const h = digest(presented);
    let match: (typeof entries)[number] | undefined;
    for (const e of entries) {
      if (timingSafeEqual(h, e.hash) && !match) match = e;
    }
    return match ? { id: match.label, roles: match.roles ?? [], auth: "bearer" } : null;
  };
}

/** Parses "label:token,label2:token2" (optionally "label:token:role1|role2"). */
export function parseTokenList(raw: string, envName: string): StaticToken[] {
  const out: StaticToken[] = [];
  for (const part of raw.split(",").map((p) => p.trim()).filter(Boolean)) {
    const [label, token, roles] = part.split(":");
    if (!label || !token) throw new ConfigError(envName, "entries must look like label:token");
    out.push({ label, token, roles: roles ? roles.split("|").filter(Boolean) : [] });
  }
  if (out.length === 0) throw new ConfigError(envName, "no tokens configured");
  return out;
}
