import { lookup as dnsLookup } from "node:dns";
import type { LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { GatewayError } from "../core/errors.js";

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, p) => (acc << 8) + Number(p), 0) >>> 0;
}

function inV4(ip: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

/**
 * Addresses a legacy-system call must never reach unless the operator listed that literal
 * address: loopback, link-local (cloud metadata), unspecified, multicast/reserved, CGNAT
 * (some clouds' metadata) and AWS's IPv6 metadata range. RFC 1918 and ULA ranges are allowed
 * because legacy systems live there and the host must already be allow-listed.
 */
export function isBlockedAddress(address: string): boolean {
  let ip = address.toLowerCase();
  if (ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4) ip = ip.slice(7);
  if (isIP(ip) === 4) {
    return (
      inV4(ip, "127.0.0.0", 8) ||
      inV4(ip, "169.254.0.0", 16) ||
      inV4(ip, "0.0.0.0", 8) ||
      inV4(ip, "100.64.0.0", 10) ||
      inV4(ip, "224.0.0.0", 4) ||
      inV4(ip, "240.0.0.0", 4)
    );
  }
  if (isIP(ip) === 6) {
    return (
      ip === "::1" ||
      ip === "::" ||
      /^fe[89ab]/.test(ip) ||
      ip.startsWith("ff") ||
      ip.startsWith("fd00:ec2:")
    );
  }
  return true;
}

function bareHost(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

export function hostKey(url: URL): string {
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.hostname.toLowerCase()}:${port}`;
}

function normalizeAllowed(entry: string): string {
  const e = entry.toLowerCase();
  const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(e);
  return m ? e : `${e}:80`;
}

export function assertHostAllowed(url: URL, allowedHosts: readonly string[]): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new GatewayError("ADAPTER_ERROR", `unsupported protocol ${url.protocol}`);
  }
  const allowed = new Set(allowedHosts.map(normalizeAllowed));
  if (!allowed.has(hostKey(url))) throw new GatewayError("ADAPTER_ERROR", `host not in allowedHosts: ${hostKey(url)}`);
}

function isExplicitLiteral(hostname: string): boolean {
  const h = bareHost(hostname.toLowerCase());
  return isIP(h) !== 0 || h === "localhost";
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

export function guardedLookup(allowBlocked: boolean) {
  return (hostname: string, options: { all?: boolean; family?: number }, cb: LookupCb): void => {
    dnsLookup(hostname, { all: true, family: options.family ?? 0 }, (err, addrs) => {
      if (err) return cb(err, "");
      const usable = addrs.filter((a) => allowBlocked || !isBlockedAddress(a.address));
      if (usable.length === 0 || usable.length !== addrs.length) {
        const e: NodeJS.ErrnoException = new Error("destination address is not permitted");
        e.code = "EBLOCKEDADDR";
        return cb(e, "");
      }
      if (options.all) return cb(null, usable);
      const first = usable[0] as LookupAddress;
      return cb(null, first.address, first.family);
    });
  };
}

export interface HttpRequestOptions {
  url: URL;
  method: string;
  headers?: Record<string, string>;
  body?: string;
  allowedHosts: readonly string[];
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
  rejectUnauthorized?: boolean;
}

export interface HttpResponse {
  status: number;
  contentType: string;
  body: string;
}

/**
 * Single guarded outbound request: allow-listed host only, address screening at connect time
 * (closes DNS-rebinding), no redirects, streamed size cap, hard timeout, TLS verification on.
 */
export function httpRequest(opts: HttpRequestOptions): Promise<HttpResponse> {
  try {
    assertHostAllowed(opts.url, opts.allowedHosts);
  } catch (e) {
    return Promise.reject(e);
  }
  const isTls = opts.url.protocol === "https:";
  const allowBlocked = isExplicitLiteral(opts.url.hostname);

  return new Promise<HttpResponse>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const transport = isTls ? https : http;
    const req = transport.request(
      opts.url,
      {
        method: opts.method,
        headers: opts.body !== undefined ? { ...opts.headers, "content-length": String(Buffer.byteLength(opts.body)) } : opts.headers,
        lookup: guardedLookup(allowBlocked) as never,
        ...(isTls ? { rejectUnauthorized: opts.rejectUnauthorized !== false } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          return finish(() => reject(new GatewayError("ADAPTER_ERROR", `redirect (${status}) not followed`)));
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (c: Buffer) => {
          total += c.length;
          if (total > opts.maxBytes) {
            req.destroy();
            finish(() => reject(new GatewayError("ADAPTER_ERROR", "response exceeded size cap")));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () =>
          finish(() =>
            resolve({
              status,
              contentType: String(res.headers["content-type"] ?? ""),
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          ),
        );
        res.on("error", (e) => finish(() => reject(new GatewayError("ADAPTER_ERROR", `response error: ${e.message}`))));
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish(() => reject(new GatewayError("ADAPTER_TIMEOUT", "request timed out")));
    }, opts.timeoutMs);
    timer.unref();

    const onAbort = () => {
      req.destroy();
      finish(() => reject(new GatewayError("ADAPTER_ERROR", "aborted")));
    };
    if (opts.signal?.aborted) return onAbort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    req.on("error", (e: NodeJS.ErrnoException) =>
      finish(() => reject(new GatewayError("ADAPTER_ERROR", `${e.code ?? "network error"}: ${e.message}`))),
    );
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}
