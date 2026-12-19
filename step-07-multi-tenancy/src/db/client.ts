import { env } from "cloudflare:workers";
import pg from "pg";

// Neon connection for the business data (sales). D1 stays for sign-in only.
//
// One client per use, closed when the work is done. A Worker cannot reuse a network
// connection from one request in another, and keeping a client in a module variable
// would be state kept between requests. The address comes from the HYPERDRIVE binding:
// env.HYPERDRIVE.connectionString points at Cloudflare's connection pool in front of the
// Neon branch step-07, not at Neon itself, so the Worker holds no database password and a
// request reuses a warm pooled connection instead of opening a new one to Neon. Locally,
// `npm run dev` uses the string in CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
// (git-ignored). It never appears in code, logs or tool results.
//
// Callers of withDb did not change when the connection moved behind Hyperdrive.
export async function withDb<T>(run: (db: pg.Client) => Promise<T>): Promise<T> {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (!connectionString) throw new Error("The HYPERDRIVE binding is not configured");
  return withConnection(connectionString, run);
}

// The same, for a database the caller has chosen. The tenant router (router.ts) uses it to
// reach the shared database or an enterprise company's own database.
export async function withConnection<T>(connectionString: string, run: (db: pg.Client) => Promise<T>): Promise<T> {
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
