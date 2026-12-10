// One-command local stack: mock legacy estate + the gateway built from this checkout.
//   npm run dev                   writes enabled (approval webhook + audit log active)
//   npm run dev -- --read-only    keep the manifest's read-only mode
// Development use only: the tokens below are public and the mock has no real security.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startMockLegacy, DEFAULTS } from "../mock-legacy/server.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const manifest = fileURLToPath(new URL("./gateway.yaml", import.meta.url));
const legacyReport = fileURLToPath(new URL("../mock-legacy/bin/legacy-report", import.meta.url));

export const DEV_TOKEN = "local-dev-token-0123456789abcdef0123456789";

if (!existsSync(cli)) {
  console.error("dist/cli.js not found. Run `npm run build` first (or use `npm run dev`, which builds).");
  process.exit(1);
}

const readOnly = process.argv.includes("--read-only");
const mockPort = Number(process.env.MOCK_PORT) || DEFAULTS.port;
const mock = await startMockLegacy({ port: mockPort });

const args = [cli, "--config", manifest, ...(readOnly ? [] : ["--allow-write"])];
const gateway = spawn(process.execPath, args, {
  cwd: root,
  stdio: ["ignore", "inherit", "inherit"],
  env: {
    PATH: process.env.PATH ?? "",
    MOCK_LEGACY_HOST: mock.hostPort,
    ERP_TOKEN: mock.erpToken,
    APPROVER_SECRET: mock.approverSecret,
    MCP_GATEWAY_TOKENS: `dev:${DEV_TOKEN}`,
    LEGACY_REPORT: legacyReport,
  },
});

console.log(
  [
    "",
    "Local stack is starting",
    `  Mock legacy estate  ${mock.url}   (inspect: ${mock.url}/__admin/requests)`,
    "  Gateway (MCP)       http://127.0.0.1:3100/mcp",
    "  Health / metrics    http://127.0.0.1:9100/readyz  /metrics",
    `  Mode                ${readOnly ? "read-only" : "writes enabled (--allow-write), approval by the mock webhook"}`,
    `  Dev token           ${DEV_TOKEN}   (INSECURE, local only)`,
    "  Audit log           ./logs/dev-audit.jsonl   (verify: npx mcp-gateway audit-verify ./logs/dev-audit.jsonl)",
    "",
    "Try it in another terminal:  npm run dev:demo",
    "Stop with Ctrl+C.",
    "",
  ].join("\n"),
);

let stopping = false;
const stop = async (code) => {
  if (stopping) return;
  stopping = true;
  gateway.kill("SIGTERM");
  await mock.close();
  process.exit(code);
};
process.once("SIGINT", () => void stop(0));
process.once("SIGTERM", () => void stop(0));
gateway.once("exit", (code) => void stop(code ?? 1));
