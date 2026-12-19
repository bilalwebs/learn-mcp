import { env } from "cloudflare:workers";
import { createAuth, parseTrustedOrigins } from "./create-auth";

// Better Auth: the sign-in server for this MCP server. The configuration itself is in
// create-auth.ts; this file only connects it to the Worker's bindings and secrets.
//
// Created once per Worker copy, like the MCP handler in mcp.ts. It holds only its
// configuration and a reference to the D1 binding, never data about a request: each
// sign-in or session check is a separate request that reads D1.
//
// index.ts routes /api/auth/* and /.well-known/* here, and protects /mcp with it.
export const auth = createAuth({
  baseURL: env.BETTER_AUTH_URL,
  secret: env.BETTER_AUTH_SECRET,
  // The D1 database bound as DB in cloudflare.config.ts: auth data only.
  database: env.DB,
  // The companies' identity providers for single sign-on, from SSO_TRUSTED_ORIGINS
  // (cloudflare.config.ts; .dev.vars locally). Empty: no extra trusted origins.
  trustedOrigins: parseTrustedOrigins(env.SSO_TRUSTED_ORIGINS),
});
