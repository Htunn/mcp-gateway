import type { IncomingMessage, ServerResponse } from "node:http";
import type { HttpOptions, McpGateway } from "../core/types.js";

interface FastifyRequestLike {
  raw: IncomingMessage;
  body?: unknown;
}
interface FastifyReplyLike {
  raw: ServerResponse;
  hijack(): unknown;
}
interface FastifyLike {
  route(opts: {
    method: string[];
    url: string;
    handler: (req: FastifyRequestLike, reply: FastifyReplyLike) => Promise<void>;
  }): unknown;
}

/** Fastify plugin: `await app.register(mcpPlugin(gateway, { authenticate }))`. */
export function mcpPlugin(gateway: McpGateway, opts?: HttpOptions) {
  const handle = gateway.handler(opts);
  const url = opts?.path ?? "/mcp";
  return async (app: FastifyLike): Promise<void> => {
    app.route({
      method: ["GET", "POST", "DELETE"],
      url,
      handler: async (req, reply) => {
        reply.hijack();
        await handle(req.raw, reply.raw, req.body);
      },
    });
  };
}
