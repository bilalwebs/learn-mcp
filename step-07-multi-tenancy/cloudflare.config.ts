import { bindings, defineConfig } from "cf/config";

// Step 7 Worker, typed config (converted from wrangler.jsonc by `cf migrate`).
// The `zod/v4` -> `zod` alias the bundle needs lives in wrangler.config.ts, next to this file.
export default defineConfig({
	worker: {
		// Worker name: it becomes part of the public URL, https://learn-mcp-step-07.<your-subdomain>.workers.dev
		name: "learn-mcp-step-07",
		// Today's date in UTC when this step was created. No nodejs_compat flag: Node.js
		// compatibility is on by default for dates from 2026-08-04.
		compatibilityDate: "2026-12-14",
		entrypoint: "src/index.ts",
		env: {
			// Public origin of the deployed Worker. Better Auth uses it as its base URL and issuer,
			// and the MCP resource is this origin plus /mcp. Not a secret. For `npm run dev`,
			// .dev.vars overrides it with http://localhost:8787.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-07.bilalwebs.workers.dev"),
			// Origins of the companies' identity providers (single sign-on), comma-separated, for
			// example "https://dev-123456.okta.com". The SSO plugin fetches a provider's discovery
			// document only from these. Better Auth also trusts them app-wide (redirects, CSRF), so
			// list only identity providers you have checked. Empty: no extra origins. Not a secret.
			// For `npm run dev`, .dev.vars overrides it.
			SSO_TRUSTED_ORIGINS: bindings.text(""),
			// Secrets are never written here. Local value: .dev.vars. Deployed value:
			// `npx cf workers secrets update BETTER_AUTH_SECRET`, run by you in your own terminal.
			BETTER_AUTH_SECRET: bindings.secret(),
			// Auth data only (users, sessions, OAuth clients, tokens, companies, members).
			// Business data lives in Neon, reached through HYPERDRIVE below.
			DB: bindings.d1({
				name: "learn-mcp-step-07-auth",
				id: "05c96cec-6414-497b-bd9a-70e5c09fd93f",
			}),
			// Company settings cache (Workers KV namespace learn-mcp-step-07-settings). KV has no
			// row-level security, so every key starts with the company: tenantKey(orgId, "settings")
			// gives org:<orgId>:settings. Neon stays the source of truth; KV only caches it.
			SETTINGS: bindings.kv({
				// The ID of that KV namespace. An ID, not a secret.
				id: "3c0f90f85edb45aaa9179ef073d6f86c",
			}),
			// Hyperdrive pools connections to the Neon branch `step-07`. The Worker holds no
			// connection string: it reads env.HYPERDRIVE.connectionString, which points at the pool.
			// The Hyperdrive config (learn-mcp-step-07-shared, role `connector`, direct Neon host) must have
			// query caching OFF: a cache that doesn't see the company setting could hand one company
			// another's rows. Check with `cf hyperdrive get <id>`: caching.disabled must be true.
			HYPERDRIVE: bindings.hyperdrive({
				// The ID of that Hyperdrive config. An ID, not a secret.
				id: "d28fe00ae18e455096a1ab79ce33ed90",
				dev: {
					// Local connection string for `npm run dev`. It holds the database password, so it is
					// never written here: set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
					// in a git-ignored file or your shell (it also overrides this value).
					connectionString: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
				},
			}),
			// The enterprise tier's own database: stockroom_enterprise on the same Neon branch,
			// through its own Hyperdrive config (learn-mcp-step-07-enterprise, role `connector`,
			// query caching OFF). Tools never use it directly: the tenant router (src/db/router.ts)
			// picks it for a company whose tenants row names this binding, and only because the
			// name is on the router's allow-list.
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				// The ID of that Hyperdrive config. An ID, not a secret.
				id: "5a15b0b0a2d3435fb7732600b8765723",
				dev: {
					// Like HYPERDRIVE above: set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE
					// in a git-ignored file or your shell, never here.
					connectionString: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE,
				},
			}),
		},
	},
});
