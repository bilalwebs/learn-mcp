import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. It holds only a reference to the factory,
// never a built server and never any request data. It serves exactly /mcp.
//
// It must be created once because notifications belong to the handler instance:
// handler.notify.resourcesChanged() reaches only the clients that opened a
// subscriptions/listen stream on this same handler, in this same Worker copy.
// The factory runs per request, and it hands the tools a function that calls back
// into the handler. That function is only called later, during a request, so the
// handler exists by then. Clients on another Worker copy are not told: they can
// still call resources/list at any time.
const handler: StatelessMcpHandler = createMcpHandler(
  () => createServer({ onNotesChanged: () => handler.notify.resourcesChanged() }),
  { route: "/mcp" },
);

export default {
  // The handler only serves /mcp. Any other path returns 404.
  // The handler is not exported directly, because Wrangler would treat a
  // function default export as a WorkerEntrypoint class.
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
