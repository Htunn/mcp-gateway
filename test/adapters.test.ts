import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCliAdapter } from "../src/adapters/cli-adapter.js";
import { createHttpAdapter } from "../src/adapters/http-adapter.js";
import { guardedLookup, httpRequest, isBlockedAddress } from "../src/adapters/net-guard.js";
import { renderArgs, renderBody, renderUrl } from "../src/adapters/template.js";
import { GatewayError } from "../src/core/errors.js";
import type { ExecutionContext } from "../src/core/types.js";

const ctx = (signal = new AbortController().signal): ExecutionContext => ({
  traceId: "t",
  actor: { id: "a", roles: [], auth: "host" },
  signal,
  toolName: "x",
});

describe("template rendering (AC-10, SR-6)", () => {
  it("escapes XML so a value cannot add elements", () => {
    const out = renderBody("<G><Id>{{id}}</Id></G>", { id: "INV-1</Id><Admin/>" }, "xml");
    expect(out).toBe("<G><Id>INV-1&lt;/Id&gt;&lt;Admin/&gt;</Id></G>");
    expect(out).not.toContain("<Admin/>");
  });

  it("builds JSON bodies structurally and keeps scalar types", () => {
    const out = renderBody('{"id":"{{id}}","n":"{{n}}","note":"x {{id}}"}', { id: '1","admin":"true', n: 5 }, "json");
    expect(JSON.parse(out as string)).toEqual({ id: '1","admin":"true', n: 5, note: 'x 1","admin":"true' });
  });

  it("percent-encodes path and query slots and keeps the origin", () => {
    const url = renderUrl("http://svc.internal:8080/items/{{id}}?q={{q}}", { id: "a/b", q: "x&y=1" });
    expect(url.origin).toBe("http://svc.internal:8080");
    expect(url.pathname).toBe("/items/a%2Fb");
    expect(url.search).toBe("?q=x%26y%3D1");
  });

  it("rejects dot segments, control characters and non-scalars", () => {
    expect(() => renderUrl("http://h:1/{{p}}", { p: ".." })).toThrow(GatewayError);
    expect(() => renderBody("<a>{{v}}</a>", { v: "line\nbreak" }, "xml")).toThrow(GatewayError);
    expect(() => renderBody("<a>{{v}}</a>", { v: { x: 1 } }, "xml")).toThrow(GatewayError);
  });

  it("renders argv elements independently and rejects injected leading dashes", () => {
    expect(renderArgs(["--month", "{{m}}"], { m: "2026-01" }, new Set())).toEqual(["--month", "2026-01"]);
    expect(renderArgs(["--m={{m}}"], { m: "-5" }, new Set())).toEqual(["--m=-5"]);
    expect(() => renderArgs(["{{m}}"], { m: "-rf" }, new Set())).toThrow(GatewayError);
    expect(renderArgs(["{{m}}"], { m: "-1" }, new Set(["m"]))).toEqual(["-1"]);
    expect(renderArgs(["a {{m}}", "--x={{o}}"], { m: "b c" }, new Set())).toEqual(["a b c"]);
  });
});

describe("net-guard (AC-11, SR-8)", () => {
  it("blocks loopback, link-local, metadata, CGNAT and mapped addresses but allows RFC1918", () => {
    for (const ip of ["127.0.0.1", "169.254.169.254", "0.0.0.0", "100.100.100.200", "224.0.0.1", "::1", "fe80::1", "::ffff:127.0.0.1", "fd00:ec2::254"]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of ["10.1.2.3", "172.16.0.9", "192.168.1.1", "93.184.216.34", "fd12:3456::1"]) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
  });

  it("refuses to resolve a hostname to a blocked address unless the literal was allow-listed", async () => {
    const lookup = guardedLookup(false);
    const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => lookup("localhost", {}, (e) => resolve(e)));
    expect(err?.code).toBe("EBLOCKEDADDR");
    const ok = await new Promise<NodeJS.ErrnoException | null>((resolve) => guardedLookup(true)("localhost", {}, (e) => resolve(e)));
    expect(ok).toBeNull();
  });

  describe("against a local server", () => {
    let server: Server;
    let base: string;
    let hostPort: string;
    let hits = 0;
    beforeAll(async () => {
      server = createServer((req, res) => {
        hits++;
        if (req.url === "/redirect") {
          res.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" }).end();
        } else if (req.url === "/big") {
          res.writeHead(200).end("x".repeat(5000));
        } else if (req.url === "/slow") {
          setTimeout(() => res.writeHead(200).end("late"), 2000).unref();
        } else if (req.url === "/fail") {
          res.writeHead(500).end("java.lang.NullPointerException at 10.0.0.5:1521");
        } else {
          res.writeHead(200, { "content-type": "text/xml" }).end(`<ok>${req.url}</ok>`);
        }
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const port = (server.address() as AddressInfo).port;
      hostPort = `127.0.0.1:${port}`;
      base = `http://${hostPort}`;
    });
    afterAll(() => {
      server.closeAllConnections();
      server.close();
    });

    const req = (path: string, extra: Partial<Parameters<typeof httpRequest>[0]> = {}) =>
      httpRequest({ url: new URL(base + path), method: "GET", allowedHosts: [hostPort], timeoutMs: 1000, maxBytes: 1000, ...extra });

    it("returns the body of an allow-listed host", async () => {
      expect((await req("/ok")).body).toBe("<ok>/ok</ok>");
    });

    it("does not follow redirects", async () => {
      hits = 0;
      await expect(req("/redirect")).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
      expect(hits).toBe(1);
    });

    it("rejects hosts that are not allow-listed without connecting", async () => {
      hits = 0;
      await expect(req("/ok", { allowedHosts: ["other.internal:80"] })).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
      expect(hits).toBe(0);
    });

    it("caps response size and enforces the timeout", async () => {
      await expect(req("/big")).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
      await expect(req("/slow", { timeoutMs: 100 })).rejects.toMatchObject({ code: "ADAPTER_TIMEOUT" });
    });

    it("aborts when the signal fires", async () => {
      const ac = new AbortController();
      const p = req("/slow", { signal: ac.signal, timeoutMs: 5000 });
      setTimeout(() => ac.abort(), 50);
      await expect(p).rejects.toBeInstanceOf(GatewayError);
    });

    it("http adapter renders the request and maps non-2xx to ADAPTER_ERROR with internal detail only", async () => {
      const adapter = createHttpAdapter({ method: "GET", url: `${base}/items/{{id}}`, allowedHosts: [hostPort], timeoutMs: 1000 });
      expect(await adapter.execute({ id: "a b" }, ctx())).toBe("<ok>/items/a%20b</ok>");
      const failing = createHttpAdapter({ method: "GET", url: `${base}/fail`, allowedHosts: [hostPort], timeoutMs: 1000 });
      const err = (await failing.execute({}, ctx()).catch((e) => e)) as GatewayError;
      expect(err.code).toBe("ADAPTER_ERROR");
      expect(err.message).not.toContain("NullPointer");
      expect(err.detail).toContain("500");
    });
  });
});

describe("cli adapter (AC-12, SR-7)", () => {
  const cfg = (over: Partial<Parameters<typeof createCliAdapter>[0]> = {}) => ({ command: "/bin/echo", args: ["{{v}}"], timeoutMs: 2000, ...over });

  it("requires an absolute command", () => {
    expect(() => createCliAdapter(cfg({ command: "echo" }))).toThrow();
  });

  it("passes a value as exactly one argv element with no shell interpretation", async () => {
    const out = await createCliAdapter(cfg()).execute({ v: "a; touch /tmp/pwned $(id) `id`" }, ctx());
    expect(out).toBe("a; touch /tmp/pwned $(id) `id`\n");
  });

  it("rejects an injected leading dash", async () => {
    await expect(createCliAdapter(cfg()).execute({ v: "-n" }, ctx())).rejects.toMatchObject({ code: "INVALID_ARGUMENTS" });
  });

  it("kills the process group on timeout", async () => {
    const adapter = createCliAdapter({ command: "/bin/sh", args: ["-c", "sleep 30 & wait"], timeoutMs: 200 });
    const started = Date.now();
    await expect(adapter.execute({}, ctx())).rejects.toMatchObject({ code: "ADAPTER_TIMEOUT" });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("kills the process when the signal aborts", async () => {
    const ac = new AbortController();
    const adapter = createCliAdapter({ command: "/bin/sleep", args: ["30"], timeoutMs: 20_000 });
    const p = adapter.execute({}, ctx(ac.signal));
    setTimeout(() => ac.abort(), 100);
    await expect(p).rejects.toBeInstanceOf(GatewayError);
  });

  it("caps output and maps non-zero exit to ADAPTER_ERROR", async () => {
    const big = createCliAdapter({ command: "/bin/sh", args: ["-c", "yes | head -c 100000"], timeoutMs: 2000, maxOutputBytes: 1000 });
    await expect(big.execute({}, ctx())).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
    const bad = createCliAdapter({ command: "/bin/sh", args: ["-c", "echo boom 10.0.0.1 >&2; exit 3"], timeoutMs: 2000 });
    const err = (await bad.execute({}, ctx()).catch((e) => e)) as GatewayError;
    expect(err.code).toBe("ADAPTER_ERROR");
    expect(err.message).not.toContain("boom");
  });

  it("scrubs the environment to the allow-list", async () => {
    process.env.MCPGW_SECRET = "leak";
    const out = (await createCliAdapter({ command: "/usr/bin/env", args: [], timeoutMs: 2000, env: ["PATH"] }).execute({}, ctx())) as string;
    expect(out).not.toContain("MCPGW_SECRET");
    expect(out).toContain("PATH=");
    delete process.env.MCPGW_SECRET;
  });

  it("reports a missing binary as ADAPTER_ERROR", async () => {
    await expect(createCliAdapter({ command: "/nonexistent/bin", args: [], timeoutMs: 1000 }).execute({}, ctx())).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
  });
});
