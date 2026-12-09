import type { IncomingMessage, ServerResponse } from "node:http";
import type { HttpOptions, McpGateway } from "../core/types.js";

type Next = (err?: unknown) => void;

/** Express (4 or 5) middleware: `app.use("/mcp", mcpMiddleware(gateway, { authenticate }))`. */
export function mcpMiddleware(gateway: McpGateway, opts?: HttpOptions) {
  const handle = gateway.handler(opts);
  return (req: IncomingMessage, res: ServerResponse, next: Next): void => {
    handle(req, res).catch(next);
  };
}
