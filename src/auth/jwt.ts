import { createPublicKey, createHmac, timingSafeEqual, verify as cryptoVerify } from "node:crypto";
import type { JsonWebKeyInput, KeyObject } from "node:crypto";
import { ConfigError } from "../core/errors.js";
import type { Actor } from "../core/types.js";
import { bearerToken, type Authenticator } from "./authenticator.js";

export type JwtAlg = "HS256" | "RS256" | "ES256";

export interface JwtOptions {
  issuer: string;
  audience: string;
  /** Allow-list; "none" is never accepted. Default depends on the key source. */
  algorithms?: JwtAlg[];
  /** HS256 shared secret, at least 32 bytes. */
  secret?: string;
  /** JWKS endpoint for RS256/ES256 keys. https required unless the host is loopback. */
  jwksUri?: string;
  rolesClaim?: string;
  clockSkewSec?: number;
  jwksCacheMs?: number;
  /** Test seam. */
  now?: () => number;
}

type Jwk = JsonWebKeyInput["key"] & { kid?: string };

const b64 = (s: string) => Buffer.from(s, "base64url");

function jsonPart(s: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(b64(s).toString("utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function jwtAuthenticator(opts: JwtOptions): Authenticator {
  if (!opts.secret && !opts.jwksUri) throw new ConfigError("auth", "jwt requires a secret or jwksUri");
  if (opts.secret && Buffer.byteLength(opts.secret) < 32) throw new ConfigError("auth.secret", "must be at least 32 bytes");
  if (opts.jwksUri) {
    const u = new URL(opts.jwksUri);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    if (u.protocol !== "https:" && !loopback) throw new ConfigError("auth.jwksUri", "must use https");
  }
  const allowed = new Set<JwtAlg>(opts.algorithms ?? (opts.secret ? ["HS256"] : ["RS256", "ES256"]));
  const skew = opts.clockSkewSec ?? 60;
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const rolesClaim = opts.rolesClaim ?? "roles";
  const cacheMs = opts.jwksCacheMs ?? 10 * 60_000;
  let jwks: { keys: Map<string, KeyObject>; fetchedAt: number } | undefined;

  async function loadKeys(force: boolean): Promise<Map<string, KeyObject>> {
    if (!force && jwks && Date.now() - jwks.fetchedAt < cacheMs) return jwks.keys;
    const res = await fetch(opts.jwksUri as string, { signal: AbortSignal.timeout(5000), redirect: "error" });
    if (!res.ok) throw new Error("jwks fetch failed");
    const body = (await res.json()) as { keys?: Array<Jwk> };
    const keys = new Map<string, KeyObject>();
    for (const k of body.keys ?? []) {
      try {
        keys.set(k.kid ?? "", createPublicKey({ key: k, format: "jwk" }));
      } catch {
        // skip unsupported key
      }
    }
    jwks = { keys, fetchedAt: Date.now() };
    return keys;
  }

  async function keyFor(kid: string | undefined): Promise<KeyObject | undefined> {
    let keys = await loadKeys(false);
    let key = keys.get(kid ?? "") ?? (keys.size === 1 && !kid ? [...keys.values()][0] : undefined);
    if (!key && jwks && Date.now() - jwks.fetchedAt > 30_000) {
      keys = await loadKeys(true);
      key = keys.get(kid ?? "") ?? (keys.size === 1 && !kid ? [...keys.values()][0] : undefined);
    }
    return key;
  }

  return async (req): Promise<Actor | null> => {
    try {
      const token = bearerToken(req);
      if (!token) return null;
      const parts = token.split(".");
      if (parts.length !== 3) return null;
      const [h, p, s] = parts as [string, string, string];
      const header = jsonPart(h);
      const payload = jsonPart(p);
      if (!header || !payload) return null;
      const alg = header.alg;
      if (typeof alg !== "string" || !allowed.has(alg as JwtAlg)) return null;

      const signingInput = Buffer.from(`${h}.${p}`);
      const sig = b64(s);
      let valid = false;
      if (alg === "HS256") {
        if (!opts.secret) return null;
        const expected = createHmac("sha256", opts.secret).update(signingInput).digest();
        valid = expected.length === sig.length && timingSafeEqual(expected, sig);
      } else {
        if (!opts.jwksUri) return null;
        const key = await keyFor(typeof header.kid === "string" ? header.kid : undefined);
        if (!key) return null;
        valid =
          alg === "RS256"
            ? cryptoVerify("sha256", signingInput, key, sig)
            : cryptoVerify("sha256", signingInput, { key, dsaEncoding: "ieee-p1363" }, sig);
      }
      if (!valid) return null;

      const t = now();
      const exp = payload.exp;
      if (typeof exp !== "number" || t > exp + skew) return null;
      if (typeof payload.nbf === "number" && t < payload.nbf - skew) return null;
      if (payload.iss !== opts.issuer) return null;
      const aud = payload.aud;
      if (!(aud === opts.audience || (Array.isArray(aud) && aud.includes(opts.audience)))) return null;
      if (typeof payload.sub !== "string" || payload.sub === "") return null;

      const rc = payload[rolesClaim];
      const roles = Array.isArray(rc) ? rc.filter((r): r is string => typeof r === "string") : typeof rc === "string" ? rc.split(" ") : [];
      return { id: payload.sub, roles, auth: "jwt" };
    } catch {
      return null;
    }
  };
}
