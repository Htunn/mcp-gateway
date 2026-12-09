import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { bearerAuthenticator, parseTokenList } from "../src/auth/authenticator.js";
import { jwtAuthenticator } from "../src/auth/jwt.js";
import { originAllowed } from "../src/auth/origin.js";
import { RateLimiter } from "../src/auth/rate-limit.js";
import { ConfigError } from "../src/core/errors.js";

const req = (headers: Record<string, string>) => ({ headers, socket: {} }) as unknown as IncomingMessage;
const b64u = (o: unknown) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
const SECRET = "s".repeat(40);
const NOW = 1_800_000_000;

function hs256(payload: Record<string, unknown>, header: Record<string, unknown> = { alg: "HS256", typ: "JWT" }, secret = SECRET): string {
  const input = `${b64u(header)}.${b64u(payload)}`;
  return `${input}.${createHmac("sha256", secret).update(input).digest("base64url")}`;
}
const claims = (over: Record<string, unknown> = {}) => ({ iss: "idp", aud: "mcp", sub: "alice", exp: NOW + 600, roles: ["billing"], ...over });

describe("bearer authenticator (SR-1, SR-3)", () => {
  const tok = "a".repeat(32);
  const auth = bearerAuthenticator([{ label: "ci", token: tok, roles: ["r"] }, { label: "ops", token: "b".repeat(32) }]);

  it("accepts a configured token and returns its label and roles", async () => {
    expect(await auth(req({ authorization: `Bearer ${tok}` }))).toEqual({ id: "ci", roles: ["r"], auth: "bearer" });
  });

  it("rejects missing, malformed, wrong and prefix tokens", async () => {
    for (const h of [undefined, "Bearer", "Basic abc", `Bearer ${tok}x`, `Bearer ${tok.slice(0, -1)}`, "Bearer " + "z".repeat(32)]) {
      expect(await auth(req(h ? { authorization: h } : {}))).toBeNull();
    }
  });

  it("refuses short tokens and empty configuration", () => {
    expect(() => bearerAuthenticator([{ label: "x", token: "short" }])).toThrow(ConfigError);
    expect(() => bearerAuthenticator([])).toThrow(ConfigError);
  });

  it("parses label:token lists with roles", () => {
    expect(parseTokenList("a:tok1:r1|r2, b:tok2", "ENV")).toEqual([
      { label: "a", token: "tok1", roles: ["r1", "r2"] },
      { label: "b", token: "tok2", roles: [] },
    ]);
    expect(() => parseTokenList("nolabel", "ENV")).toThrow(ConfigError);
  });
});

describe("jwt authenticator (SR-1)", () => {
  const auth = jwtAuthenticator({ issuer: "idp", audience: "mcp", secret: SECRET, now: () => NOW });
  const bearer = (t: string) => req({ authorization: `Bearer ${t}` });

  it("accepts a valid HS256 token and maps roles", async () => {
    expect(await auth(bearer(hs256(claims())))).toEqual({ id: "alice", roles: ["billing"], auth: "jwt" });
  });

  it("rejects expired (beyond skew), not-yet-valid, wrong issuer/audience, missing sub", async () => {
    expect(await auth(bearer(hs256(claims({ exp: NOW - 120 }))))).toBeNull();
    expect(await auth(bearer(hs256(claims({ exp: NOW - 30 }))))).not.toBeNull();
    expect(await auth(bearer(hs256(claims({ nbf: NOW + 300 }))))).toBeNull();
    expect(await auth(bearer(hs256(claims({ iss: "evil" }))))).toBeNull();
    expect(await auth(bearer(hs256(claims({ aud: "other" }))))).toBeNull();
    expect(await auth(bearer(hs256(claims({ sub: "" }))))).toBeNull();
    expect(await auth(bearer(hs256(claims({ exp: undefined }))))).toBeNull();
  });

  it("accepts audience arrays", async () => {
    expect(await auth(bearer(hs256(claims({ aud: ["x", "mcp"] }))))).not.toBeNull();
  });

  it("rejects alg none, unlisted algorithms, bad signatures and garbage", async () => {
    expect(await auth(bearer(`${b64u({ alg: "none" })}.${b64u(claims())}.`))).toBeNull();
    expect(await auth(bearer(hs256(claims(), { alg: "HS512" })))).toBeNull();
    expect(await auth(bearer(hs256(claims(), undefined, "w".repeat(40))))).toBeNull();
    expect(await auth(bearer("a.b"))).toBeNull();
    expect(await auth(bearer("a.b.c"))).toBeNull();
    expect(await auth(req({}))).toBeNull();
  });

  it("requires a long secret, a key source, and https JWKS", () => {
    expect(() => jwtAuthenticator({ issuer: "i", audience: "a", secret: "short" })).toThrow(ConfigError);
    expect(() => jwtAuthenticator({ issuer: "i", audience: "a" })).toThrow(ConfigError);
    expect(() => jwtAuthenticator({ issuer: "i", audience: "a", jwksUri: "http://idp.example.com/jwks" })).toThrow(ConfigError);
  });

  it("verifies RS256 and ES256 tokens against a JWKS endpoint", async () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const keys = [
      { ...rsa.publicKey.export({ format: "jwk" }), kid: "rsa1" },
      { ...ec.publicKey.export({ format: "jwk" }), kid: "ec1" },
    ];
    const server = createServer((_q, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys })));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const jwksUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`;
      const a = jwtAuthenticator({ issuer: "idp", audience: "mcp", jwksUri, now: () => NOW });
      const mk = (alg: string, kid: string, key: any, dsa?: boolean) => {
        const input = `${b64u({ alg, kid })}.${b64u(claims())}`;
        const sig = sign("sha256", Buffer.from(input), dsa ? { key, dsaEncoding: "ieee-p1363" } : key);
        return `${input}.${sig.toString("base64url")}`;
      };
      expect((await a(bearer(mk("RS256", "rsa1", rsa.privateKey))))?.id).toBe("alice");
      expect((await a(bearer(mk("ES256", "ec1", ec.privateKey, true))))?.id).toBe("alice");
      expect(await a(bearer(mk("RS256", "unknown", rsa.privateKey)))).toBeNull();
      expect(await a(bearer(mk("RS256", "ec1", rsa.privateKey)))).toBeNull();
      expect(await a(bearer(hs256(claims())))).toBeNull();
    } finally {
      server.close();
    }
  });
});

describe("origin and rate limit (SR-2, SR-5)", () => {
  it("allows absent Origin and listed origins only", () => {
    expect(originAllowed(req({}), [])).toBe(true);
    expect(originAllowed(req({ origin: "https://app.example.com" }), ["https://app.example.com/"])).toBe(true);
    expect(originAllowed(req({ origin: "https://evil.example" }), ["https://app.example.com"])).toBe(false);
    expect(originAllowed(req({ origin: "http://localhost:3000" }), [])).toBe(false);
  });

  it("limits per key within a sliding minute", () => {
    let t = 0;
    const rl = new RateLimiter(2, () => t);
    expect([rl.take("a"), rl.take("a"), rl.take("a"), rl.take("b")]).toEqual([true, true, false, true]);
    t = 61_000;
    expect(rl.take("a")).toBe(true);
  });
});
