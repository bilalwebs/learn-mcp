import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime (workerd), using the same
// wrangler.jsonc as the real Worker.
//
// The test D1 database starts empty, so the auth migrations (migrations/, the same
// files `wrangler d1 migrations apply` uses) are read here, in Node, handed to the
// tests as the TEST_MIGRATIONS binding, and applied by test/apply-migrations.ts.
export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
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
      hookTimeout: 180_000,
    },
  };
});
