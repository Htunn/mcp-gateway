import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildGateway, loadManifest, parseManifest } from "../src/config/loader.js";
import { compileObject } from "../src/config/schema-compiler.js";
import { manifestJsonSchema } from "../src/config/manifest-schema.js";
import { ConfigError } from "../src/core/errors.js";
import { tmpDir } from "./helpers.js";

const base = (tool = "", server = "", policies = "") => `
version: "1.0"
server: { name: s, version: 1.0.0, transport: stdio${server} }
policies: { audit: {} ${policies} }
tools:
${tool || "  []"}
`;

const httpTool = (extra = "", url = "http://legacy.internal:8080/x/{{id}}", hosts = "[legacy.internal:8080]") => `
  - name: get_x
    description: d
    risk: read
    inputSchema: { id: { type: string, maxLength: 10, required: true } }
    adapter: { type: http, method: GET, url: "${url}", allowedHosts: ${hosts} ${extra} }
`;

const fails = (yaml: string, env: NodeJS.ProcessEnv = {}) => {
  try {
    parseManifest(yaml, env);
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as ConfigError).message;
  }
  throw new Error("expected ConfigError");
};

describe("manifest validation (AC-14, SR-10)", () => {
  it("accepts the shipped examples", () => {
    const env = { MCP_GATEWAY_TOKENS: "a:" + "t".repeat(32), ERP_TOKEN: "e" };
    expect(loadManifest("examples/sidecar-soap/gateway.yaml", { env }).tools[0]?.name).toBe("get_customer_invoice");
    expect(loadManifest("examples/sidecar-cli/gateway.yaml", { env }).tools[0]?.adapter.type).toBe("cli");
  });

  it("applies secure defaults", () => {
    const m = parseManifest(base());
    expect(m.policies.readOnlyMode).toBe(true);
    expect(m.policies.redaction.enabled).toBe(true);
    expect(m.policies.audit.redactArgs).toBe(true);
    expect(m.server.host).toBe("127.0.0.1");
  });

  it("names the offending path for unknown keys, missing risk and bad types", () => {
    expect(fails(base(httpTool("").replace("    risk: read\n", "")))).toMatch(/tools\.0\.risk/);
    expect(fails(base(httpTool(", surprise: 1")))).toMatch(/tools\.0\.adapter/);
    expect(fails(base().replace("transport: stdio", "transport: smoke"))).toMatch(/server\.transport/);
    expect(fails(base("", ", nope: 1"))).toMatch(/server/);
  });

  it("fails on unresolved environment variables without echoing other values", () => {
    const msg = fails(base(httpTool(", headers: { Authorization: 'Bearer ${MISSING_TOKEN}' }")));
    expect(msg).toContain("MISSING_TOKEN");
    expect(msg).toMatch(/tools\[0\]\.adapter\.headers\.Authorization/);
    const set = parseManifest(base(httpTool(", headers: { Authorization: 'Bearer ${TOK}' }")), { TOK: "s3cret" });
    expect((set.tools[0]!.adapter as any).headers.Authorization).toBe("Bearer s3cret");
  });

  it("does not interpolate inside patterns, templates or descriptions", () => {
    const m = parseManifest(base(httpTool().replace("description: d", "description: 'costs ${USD}'")));
    expect(m.tools[0]!.description).toBe("costs ${USD}");
  });

  it("rejects undeclared template slots, dynamic hosts, and hosts missing from allowedHosts", () => {
    expect(fails(base(httpTool("", "http://legacy.internal:8080/x/{{nope}}")))).toMatch(/\{\{nope\}\}/);
    expect(fails(base(httpTool("", "http://{{id}}.internal:8080/x")))).toMatch(/static/);
    expect(fails(base(httpTool("", "http://legacy.internal:8080/x", "[other.internal:8080]")))).toMatch(/allowedHosts/);
    expect(fails(base(httpTool("", "http://legacy.internal:8080/x", "[legacy.internal]")))).toMatch(/host:port/);
    expect(fails(base(httpTool("", "ftp://legacy.internal:8080/x", "[legacy.internal:8080]")))).toMatch(/http/);
  });

  it("rejects relative CLI commands, duplicate tools, and approval none on non-write tools", () => {
    const cli = (cmd: string) => `
  - name: c
    description: d
    risk: read
    inputSchema: { m: { type: string, required: true } }
    adapter: { type: cli, command: ${cmd}, args: ["{{m}}"] }`;
    expect(fails(base(cli("report")))).toMatch(/absolute/);
    expect(fails(base(httpTool() + httpTool()))).toMatch(/duplicate/);
    expect(fails(base(httpTool().replace("risk: read", "risk: read\n    approval: none")))).toMatch(/write/);
  });

  it("rejects oversized files, YAML alias bombs and invalid YAML", () => {
    expect(fails("a: " + "x".repeat(300_000))).toMatch(/exceeds/);
    const anchors = Array.from({ length: 150 }, () => "- *a").join("\n");
    expect(fails(`a: &a [1]\nb:\n${anchors}`)).toMatch(/YAML/);
    expect(fails("a: [unclosed")).toMatch(/YAML/);
  });

  it("reports unreadable files without leaking the OS error", () => {
    expect(() => loadManifest("/nonexistent/gateway.yaml")).toThrow(/cannot read/);
  });

  it("publishes a JSON Schema for editors", () => {
    const schema = manifestJsonSchema() as any;
    expect(schema.properties.version).toBeDefined();
    expect(schema.properties.tools).toBeDefined();
  });
});

describe("inputSchema compiler (B5)", () => {
  const compile = (props: any) => compileObject(props, "t");
  it("makes properties optional unless required and rejects unknown keys", () => {
    const s = compile({ a: { type: "string", required: true }, b: { type: "integer", minimum: 1, maximum: 5 } });
    expect(s.safeParse({ a: "x" }).success).toBe(true);
    expect(s.safeParse({}).success).toBe(false);
    expect(s.safeParse({ a: "x", b: 6 }).success).toBe(false);
    expect(s.safeParse({ a: "x", b: 1.5 }).success).toBe(false);
    expect(s.safeParse({ a: "x", c: 1 }).success).toBe(false);
  });

  it("caps every string at 1024 characters by default", () => {
    const s = compile({ a: { type: "string", required: true } });
    expect(s.safeParse({ a: "x".repeat(1024) }).success).toBe(true);
    expect(s.safeParse({ a: "x".repeat(1025) }).success).toBe(false);
  });

  it("supports enum, array and nested object types", () => {
    const s = compile({
      e: { type: "enum", enum: ["a", "b"], required: true },
      l: { type: "array", items: { type: "string", maxLength: 3 }, maxItems: 2 },
      o: { type: "object", properties: { n: { type: "number", required: true } } },
    });
    expect(s.safeParse({ e: "a", l: ["x"], o: { n: 1 } }).success).toBe(true);
    expect(s.safeParse({ e: "c" }).success).toBe(false);
    expect(s.safeParse({ e: "a", l: ["x", "y", "z"] }).success).toBe(false);
    expect(s.safeParse({ e: "a", o: {} }).success).toBe(false);
  });

  it("rejects unsafe patterns and incomplete type definitions", () => {
    expect(() => compile({ a: { type: "string", pattern: "(a+)+$" } })).toThrow(ConfigError);
    expect(() => compile({ a: { type: "string", pattern: "(" } })).toThrow(ConfigError);
    expect(() => compile({ a: { type: "array" } })).toThrow(ConfigError);
    expect(() => compile({ a: { type: "object" } })).toThrow(ConfigError);
    expect(() => compile({ a: { type: "enum" } })).toThrow(ConfigError);
  });
});

describe("buildGateway (AC-7, AC-14)", () => {
  const http = (auth: string, host = "127.0.0.1") =>
    parseManifest(`
version: "1.0"
server: { name: s, version: "1", transport: http, host: ${host}, port: 0, healthPort: 0 ${auth} }
`);

  it("refuses the http transport without authentication", async () => {
    await expect(buildGateway(http(""))).rejects.toThrow(/authentication is required/);
    await expect(buildGateway(http(", auth: { type: none }"))).rejects.toThrow(/authentication is required/);
  });

  it("allows --insecure-no-auth only on loopback", async () => {
    await expect(buildGateway(http(""), { insecureNoAuth: true })).resolves.toBeDefined();
    await expect(buildGateway(http("", "0.0.0.0"), { insecureNoAuth: true })).rejects.toThrow(/loopback/);
  });

  it("requires the token environment variable and long tokens", async () => {
    const m = http(", auth: { type: bearer, tokensEnv: GW_TOKENS }");
    await expect(buildGateway(m, { env: {} })).rejects.toThrow(/GW_TOKENS/);
    await expect(buildGateway(m, { env: { GW_TOKENS: "a:short" } })).rejects.toThrow(/32 bytes/);
    const ok = await buildGateway(m, { env: { GW_TOKENS: "a:" + "x".repeat(32) } });
    expect(ok.httpOptions?.authenticate).toBeTypeOf("function");
  });

  it("fails when the audit file cannot be opened", async () => {
    const { dir, cleanup } = await tmpDir();
    try {
      await writeFile(join(dir, "f"), "");
      const m = parseManifest(base("", "", `, audit: { jsonlPath: "${join(dir, "f", "x.jsonl")}" }`).replace("policies: { audit: {} , audit", "policies: { audit"));
      await expect(buildGateway(m)).rejects.toThrow(/audit file/);
      await mkdir(join(dir, "ok"));
    } finally {
      await cleanup();
    }
  });

  it("requires the approval webhook secret", async () => {
    const m = parseManifest(`
version: "1.0"
server: { name: s, version: "1", transport: stdio }
policies: { approval: { type: webhook, url: "https://approver.example.com/hook", secretEnv: APPROVER_SECRET } }
`);
    await expect(buildGateway(m, { env: {} })).rejects.toThrow(/APPROVER_SECRET/);
    await expect(buildGateway(m, { env: { APPROVER_SECRET: "x" } })).resolves.toBeDefined();
  });
});
