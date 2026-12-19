import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime (workerd), using the same
// cloudflare.config.ts as the real Worker.
//
// The test D1 database starts empty, so the auth migrations (migrations/, the same
// files `wrangler d1 migrations apply` uses) are read here, in Node, handed to the
// tests as the TEST_MIGRATIONS binding, and applied by test/apply-migrations.ts.
// The Hyperdrive binding must have a local connection string or the test Worker won't start.
// This one is a harmless stand-in that nothing connects to: the database tests replace the
// binding with the throwaway test database (test/db/support.ts), and the others never use it.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgresql://unused:unused@127.0.0.1:5432/unused";
// The same for the enterprise binding. The database tests point it at a throwaway enterprise
// database of their own (test/db/support.ts).
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??=
  "postgresql://unused:unused@127.0.0.1:5432/unused";
export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        config: true,
        miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      // Creates, migrates and seeds a throwaway Neon database for the run, and drops it
      // at the end (see the top of that file).
      globalSetup: ["./test/global-setup.ts"],
      // The database tests talk to Neon over the network.
      testTimeout: 30_000,
      // The database tests share one small Neon compute. With every file at once (18 since step 6)
      // simple statements queue past their 5-second timeout, so run a few files at a time.
      maxWorkers: 4,
      hookTimeout: 180_000,
    },
  };
});
