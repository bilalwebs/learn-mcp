https://learn-mcp-step-04.bilalwebs.workers.dev/mcp

# Step 04 Notes: Authorization with Better Auth and D1

## Summary

In this step, I secured the MCP server using Better Auth and OAuth with Cloudflare D1 for authentication. Every authenticated user belongs to a company with a role, and each user's notes are isolated using company and user ID prefixes in Workers KV. I also added an admin-only tool to list company members and protected the `/mcp` endpoint so only authenticated users can access the server.

The project runs on Cloudflare Workers. After configuring the required Cloudflare resources and secrets, applying the D1 migrations, and deploying the Worker, the server can be connected from Claude or ChatGPT through the OAuth sign-in flow to access the protected tools.

## CIMD Status

CIMD implementation has been intentionally deferred.

Reason:

- Better Auth 1.7.30 requires a secure transport that performs DNS resolution once, rejects RFC 6890 addresses, preserves TLS hostname verification, and prevents DNS rebinding.
- The official package only provides a Node.js implementation (`@better-auth/cimd/node`).
- After reviewing the official Better Auth documentation and Cloudflare Workers documentation, no official Workers-compatible transport implementation currently exists.
- Better Auth explicitly states that performing a DNS lookup and then calling `globalThis.fetch()` is not acceptable.
- Therefore, CIMD is intentionally postponed until Better Auth or Cloudflare provides a compliant Workers implementation.

Current decision:

- Continue Step 04 using Dynamic Client Registration (DCR).
- Keep the project architecture compatible with future CIMD support.
- Do not remove or redesign anything because of this limitation.
- CIMD will be enabled later when an official Workers solution becomes available.

## Audit (2026-12-11)

An audit of this step against the Step 04 README, checked against the code, the configuration, the migrations, the tests and the live Worker.

### Findings

- Prompts 1 to 6 are implemented.
- 56 of 56 tests pass (`npm test`), and the type check passes (`npm run typecheck`).
- Deployed:
  - The Worker `learn-mcp-step-04` is deployed: version `fd6b7350-b3db-478a-84d8-57e5b04d0e99`, 2026-12-10 19:14 UTC.
  - `BETTER_AUTH_SECRET` is set on it, and the remote D1 database has `0001_better_auth.sql` applied.
- Live at https://learn-mcp-step-04.bilalwebs.workers.dev:
  - `/mcp` without a token answers 401, and its `WWW-Authenticate` points to `/.well-known/oauth-protected-resource/mcp`.
  - The discovery documents, `/api/auth/jwks` and `/sign-in` answer 200.
  - The hostname matches `BETTER_AUTH_URL`.
- Sign-in from Claude and ChatGPT (from the remote D1 tables):
  - A client named `Claude` (redirect `https://claude.ai/api/mcp/auth_callback`) and a client named `ChatGPT` (redirect `https://chatgpt.com/connector_platform_oauth_redirect`) registered on 2026-12-10, both through Dynamic Client Registration.
  - Each has one consent tied to a company and has received refresh tokens.
  - Manually verified by Bilal in both Claude and ChatGPT: OAuth sign-in, `create_note`, `get_note`, `list_notes`, `delete_note` and `list_company_members`.
  - The live NOTES KV namespace currently has no keys, which matches notes created and then deleted during that testing.
- The security review (Prompt 8) has been done (findings below). None of its findings breaks a Step 04 requirement, and none has been fixed yet.
- Local only: the token endpoint under `npm run dev` fails with "Failed to decrypt private key". `.dev.vars` was changed (18:43 UTC) after the local signing key in the `jwks` table was created (15:00 UTC). The tests are not affected, because they start from an empty database.
- CIMD is deferred (see above). Dynamic Client Registration is the only way clients register.

### Security review findings (Prompt 8)

All optional for Step 04; none has been fixed yet.

- Medium: sign-in has no working rate limit on the deployed Worker.
  - Better Auth turns rate limiting on only when `NODE_ENV` is `production`. This Worker sets no `NODE_ENV`, so it is off.
  - If turned on, it would count requests in memory (separate for each Worker copy) and key them on `X-Forwarded-For`, which Workers don't send.
  - Found by reading the code and the deploy bundle; not tested against the live server.
- Low: anyone can register an OAuth client (`allowUnauthenticatedClientRegistration: true`). No data is reachable without signing in and approving on `/consent`, but client rows can pile up in D1.
- Low: `/consent` shows `client_id` and `scope` from its own URL without checking them on the server first. Better Auth checks the signed request when the form is posted, so nothing can be approved that wasn't requested.
- Low: `list_company_members` doesn't catch storage errors the way the notes tools do, so a D1 failure reaches the client as the SDK's error instead of a clear retry message.
- Low: `/mcp` also accepts older-protocol clients (the default `legacy: "stateless"`). Better Auth's MCP docs recommend `legacy: "reject"`.
- Informational: changing `BETTER_AUTH_SECRET` breaks every signing key already stored in the `jwks` table, and with it every new sign-in. That is how the local "Failed to decrypt private key" error arose.

### Still missing for the submission checklist

- [x] NOTES.md starts with this step's live `/mcp` URL
- [x] It works in claude.ai or Claude Desktop (manually verified)
- [x] It works in ChatGPT (custom MCP server) (manually verified)
- [x] `claude.png` and `chatgpt.png` in this folder
- [ ] Project defence recorded, with its link in this file
- [ ] Practice answers on one line (`Practice: 1 B, 2 D, â€¦`)
- [x] Prompt 8 security review done (findings above, not fixed)
- [ ] Code committed and pushed (no Step 04 file is tracked in git yet)
- [ ] Tagged `step-04-done` and pushed
- [ ] Submitted through the form
- [x] Reflection: three lines at the end of this file

### Commands used for the audit

```text
npm run typecheck
npm test
npx wrangler dev --port 8787
curl -i http://localhost:8787/.well-known/oauth-protected-resource/mcp
curl -i http://localhost:8787/.well-known/oauth-authorization-server/api/auth
curl -i -X POST http://localhost:8787/mcp -H "content-type: application/json" -d "{}"
npx wrangler d1 migrations list learn-mcp-step-04-auth --local
npx wrangler d1 migrations list learn-mcp-step-04-auth --remote
npx wrangler deployments list --name learn-mcp-step-04
npx wrangler secret list --name learn-mcp-step-04
curl -i -X POST https://learn-mcp-step-04.bilalwebs.workers.dev/mcp -H "content-type: application/json" -d "{}"
curl -i https://learn-mcp-step-04.bilalwebs.workers.dev/.well-known/oauth-protected-resource/mcp
npx wrangler d1 execute learn-mcp-step-04-auth --remote --command "select name, createdAt from oauthClient"
npx wrangler kv key list --binding NOTES --remote
npx wrangler deploy --dry-run --outdir <temp folder>
```

## Reflection

**What I learned:**  
I learned how to secure an MCP server using Better Auth and OAuth, use Cloudflare D1 to manage authentication data, and keep each user's notes isolated by company and user identity.

**What was hard and how I got past it:**  
Setting up Better Auth, the OAuth flow, and tenant isolation was the most challenging part. I overcame these challenges by carefully following the documentation, testing each feature step by step, and fixing issues as they appeared.

**What I will learn next:**  
Next, I want to learn how to use Neon with relational databases and build more advanced MCP servers with secure and scalable data access.
