import { bindings, defineConfig } from "cf/config";

// Step 6 Worker, typed config (converted from wrangler.jsonc by `cf migrate`).
// The `zod/v4` -> `zod` alias the bundle needs lives in wrangler.config.ts, next to this file.
export default defineConfig({
	worker: {
		// Worker name: it becomes part of the public URL, https://learn-mcp-step-06.<your-subdomain>.workers.dev
		name: "learn-mcp-step-06",
		// Today's date in UTC when this step was created. No nodejs_compat flag: Node.js
		// compatibility is on by default for dates from 2026-08-04.
		compatibilityDate: "2026-12-12",
		entrypoint: "src/index.ts",
		env: {
			// Public origin of the deployed Worker. Better Auth uses it as its base URL and issuer,
			// and the MCP resource is this origin plus /mcp. Not a secret. For `npm run dev`,
			// .dev.vars overrides it with http://localhost:8787.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-06.bilalwebs.workers.dev"),
			// Secrets are never written here. Local value: .dev.vars. Deployed value:
			// `npx cf workers secrets update BETTER_AUTH_SECRET`, run by you in your own terminal.
			BETTER_AUTH_SECRET: bindings.secret(),
			// Auth data only (users, sessions, OAuth clients, tokens, companies, members).
			// Business data lives in Neon, reached through HYPERDRIVE below.
			DB: bindings.d1({
				name: "learn-mcp-step-06-auth",
				// MANUAL STEP (later part): replace with the ID of the new D1 database.
				id: "REPLACE_WITH_NEW_D1_ID_FOR_learn-mcp-step-06-auth",
			}),
			// Hyperdrive pools connections to the Neon branch `step-06`. The Worker holds no
			// connection string: it reads env.HYPERDRIVE.connectionString, which points at the pool.
			// The Hyperdrive config (learn-mcp-step-06-neon, role `connector`, direct Neon host) must have
			// query caching OFF: a cache that doesn't see the company setting could hand one company
			// another's rows. Check with `cf hyperdrive get <id>`: caching.disabled must be true.
			HYPERDRIVE: bindings.hyperdrive({
				// The ID of that Hyperdrive config. An ID, not a secret.
				id: "ea9598bda73143fe9a2645f737580208",
				dev: {
					// Local connection string for `npm run dev`. It holds the database password, so it is
					// never written here: set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
					// in a git-ignored file or your shell (it also overrides this value).
					connectionString: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
				},
			}),
		},
	},
});
