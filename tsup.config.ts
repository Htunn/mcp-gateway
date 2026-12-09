import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: { index: "src/index.ts", express: "src/transports/express.ts", fastify: "src/transports/fastify.ts" },
    format: ["esm", "cjs"],
    dts: true,
    clean: false,
    target: "node22",
    sourcemap: true,
    splitting: false,
    external: ["zod", "@opentelemetry/api", "@modelcontextprotocol/sdk", "yaml"],
  },
  {
    entry: { cli: "src/cli.ts" },
    format: ["esm"],
    target: "node22",
    sourcemap: true,
    banner: { js: "#!/usr/bin/env node" },
    external: ["zod", "@opentelemetry/api", "@modelcontextprotocol/sdk", "yaml"],
  },
]);
