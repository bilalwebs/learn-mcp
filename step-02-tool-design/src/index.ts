import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. It holds only a reference to the factory,
// never a built server and never any request data. It serves exactly /mcp.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  // The handler only serves /mcp. Any other path returns 404 (checked locally and
  // on the deployed Worker).
  // The handler is not exported directly, because Wrangler would treat a
  // function default export as a WorkerEntrypoint class.
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
