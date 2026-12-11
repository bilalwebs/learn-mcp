import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/create-auth";

// Read only by Better Auth's CLI, in Node, to write the D1 schema:
//
//   npx auth generate --config auth-cli.ts --output migrations/0001_better_auth.sql
//
// src/auth.ts can't be used for this: it imports "cloudflare:workers", which only
// exists inside the Worker, and the CLI can't reach D1. So this file builds the same
// configuration (createAuth) on an empty in-memory SQLite database. D1 is SQLite, so
// the generated SQL is what D1 needs. Nothing here runs in the Worker or holds a
// real secret.
export const auth = createAuth({
  baseURL: "http://localhost:8787",
  secret: "schema-generation-only-not-a-real-secret-0000",
  database: new DatabaseSync(":memory:"),
});
