import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";

// Gives each test file's D1 database the same tables as the real one. Already-applied
// migrations are skipped, so running this before every file is safe.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
