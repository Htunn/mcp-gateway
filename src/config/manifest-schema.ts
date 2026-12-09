import { z } from "zod";

const NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

export interface PropSchema {
  type: "string" | "integer" | "number" | "boolean" | "enum" | "array" | "object";
  description?: string;
  required?: boolean;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  enum?: Array<string | number>;
  items?: PropSchema;
  properties?: Record<string, PropSchema>;
  maxItems?: number;
  allowLeadingDash?: boolean;
}

const propSchema: z.ZodType<PropSchema> = z.lazy(() =>
  z.strictObject({
    type: z.enum(["string", "integer", "number", "boolean", "enum", "array", "object"]),
    description: z.string().max(500).optional(),
    required: z.boolean().optional(),
    pattern: z.string().max(500).optional(),
    minLength: z.number().int().min(0).optional(),
    maxLength: z.number().int().min(1).max(100_000).optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    enum: z.array(z.union([z.string(), z.number()])).min(1).optional(),
    items: propSchema.optional(),
    properties: z.record(z.string(), propSchema).optional(),
    maxItems: z.number().int().min(1).max(1000).optional(),
    allowLeadingDash: z.boolean().optional(),
  }),
);

const adapterHttp = z.strictObject({
  type: z.literal("http"),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  url: z.string().min(1),
  allowedHosts: z.array(z.string().regex(/^(\[[^\]]+\]|[^:\s]+):\d{1,5}$/, "must be host:port")).min(1),
  headers: z.record(z.string(), z.string()).optional(),
  bodyTemplate: z.string().optional(),
  bodyEncoding: z.enum(["xml", "json", "form", "none"]).optional(),
  timeoutMs: z.number().int().min(100).max(300_000).optional(),
});

const adapterCli = z.strictObject({
  type: z.literal("cli"),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.array(z.string()).default([]),
  cwd: z.string().optional(),
  timeoutMs: z.number().int().min(100).max(300_000).optional(),
});

const tool = z.strictObject({
  name: z.string().regex(NAME),
  description: z.string().min(1).max(2000),
  risk: z.enum(["read", "write", "destructive"]),
  allowedRoles: z.array(z.string().min(1)).optional(),
  approval: z.enum(["required", "none"]).optional(),
  timeoutMs: z.number().int().min(100).max(300_000).optional(),
  inputSchema: z.record(z.string(), propSchema).default({}),
  outputFields: z.array(z.string().min(1)).optional(),
  adapter: z.discriminatedUnion("type", [adapterHttp, adapterCli]),
});

const auth = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("bearer"), tokensEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/i) }),
  z.strictObject({
    type: z.literal("jwt"),
    issuer: z.string().min(1),
    audience: z.string().min(1),
    secretEnv: z.string().optional(),
    jwksUri: z.string().optional(),
    algorithms: z.array(z.enum(["HS256", "RS256", "ES256"])).optional(),
    rolesClaim: z.string().optional(),
  }),
  z.strictObject({ type: z.literal("none") }),
]);

export const manifestSchema = z.strictObject({
  version: z.literal("1.0"),
  server: z.strictObject({
    name: z.string().min(1).max(100),
    version: z.string().min(1).max(50),
    transport: z.enum(["stdio", "http"]),
    host: z.string().default("127.0.0.1"),
    port: z.number().int().min(0).max(65535).default(3100),
    path: z.string().startsWith("/").default("/mcp"),
    allowedOrigins: z.array(z.string()).default([]),
    auth: auth.optional(),
    healthPort: z.number().int().min(0).max(65535).default(9100),
    healthHost: z.string().default("127.0.0.1"),
    stdioRoles: z.array(z.string()).default([]),
    maxBodyBytes: z.number().int().min(1024).max(16 * 1024 * 1024).default(1024 * 1024),
    rateLimitPerMinute: z.number().int().min(1).max(100_000).default(60),
    drainMs: z.number().int().min(0).max(600_000).default(10_000),
  }),
  policies: z
    .strictObject({
      readOnlyMode: z.boolean().default(true),
      maxOutputChars: z.number().int().min(100).max(1_000_000).default(16_000),
      approvalTimeoutMs: z.number().int().min(1000).max(3_600_000).default(60_000),
      defaultToolTimeoutMs: z.number().int().min(100).max(300_000).default(15_000),
      maxConcurrent: z.number().int().min(1).max(1000).default(16),
      redaction: z
        .strictObject({
          enabled: z.boolean().default(true),
          jsonFields: z.array(z.string()).default([]),
          patterns: z
            .array(
              z.strictObject({
                name: z.string().min(1),
                regex: z.string().min(1),
                replacement: z.string().optional(),
                flags: z.string().regex(/^[imsu]*$/).optional(),
              }),
            )
            .default([]),
        })
        .default({ enabled: true, jsonFields: [], patterns: [] }),
      audit: z
        .strictObject({
          jsonlPath: z.string().min(1).optional(),
          redactArgs: z.boolean().default(true),
          maxFileBytes: z.number().int().min(1024).optional(),
          maxFiles: z.number().int().min(1).max(1000).optional(),
        })
        .default({ redactArgs: true }),
      approval: z
        .strictObject({
          type: z.literal("webhook"),
          url: z.string().url(),
          secretEnv: z.string().min(1),
          timeoutMs: z.number().int().min(1000).max(3_600_000).optional(),
        })
        .optional(),
    })
    .default({
      readOnlyMode: true,
      maxOutputChars: 16_000,
      approvalTimeoutMs: 60_000,
      defaultToolTimeoutMs: 15_000,
      maxConcurrent: 16,
      redaction: { enabled: true, jsonFields: [], patterns: [] },
      audit: { redactArgs: true },
    }),
  tools: z.array(tool).default([]),
});

export type Manifest = z.infer<typeof manifestSchema>;
export type ManifestTool = Manifest["tools"][number];

export function manifestJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(manifestSchema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
}
