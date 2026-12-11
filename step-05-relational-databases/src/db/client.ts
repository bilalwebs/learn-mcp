import { env } from "cloudflare:workers";
import pg from "pg";

// Neon connection for the business data (sales). D1 stays for sign-in only.
//
// One client per use, closed when the work is done. A Worker cannot reuse a network
// connection from one request in another, and keeping a client in a module variable
// would be state kept between requests. `env.DATABASE_URL` is a secret (the pooled
// Neon host of branch step-05), set with `npx wrangler secret put DATABASE_URL`
// and, locally, in .dev.vars. It never appears in code, logs or tool results.
//
// Step 6 moves this connection behind Hyperdrive; callers of withDb do not change.
export async function withDb<T>(run: (db: pg.Client) => Promise<T>): Promise<T> {
  const connectionString = env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");

  const client = new pg.Client({ connectionString });
  // Without a listener, a dropped connection is an unhandled 'error' event that
  // crashes the request. Log it (the message has no connection string) and carry on.
  client.on("error", (err) => console.error("Neon connection error:", err.message));

  await client.connect();
  try {
    return await run(client);
  } finally {
    // Closing must never hide the real result or error of `run`.
    await client.end().catch((err: unknown) => console.error("Neon close failed:", err));
  }
}
