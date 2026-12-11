import type { D1Migration } from "cloudflare:test";

// The test-only binding set in vitest.config.ts: the auth migrations, read in Node.
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
