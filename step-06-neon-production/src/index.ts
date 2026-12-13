import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { auth } from "./auth";
import { resolveIdentity, toAuthInfo, type IdentityRefusal } from "./identity";
import { serveMcp, serveMcpPreflight } from "./mcp";
import { consentPage, selectCompanyPage, signInPage } from "./pages";

// Better Auth serves every one of its routes under this base path (its default):
// sign-up and sign-in, sessions, organizations, /jwks and the mcp() OAuth endpoints
// such as /oauth2/authorize, /oauth2/token and /oauth2/register.
const AUTH_BASE_PATH = "/api/auth";

// What a caller with a valid token but no usable identity is told. These are 403s:
// the token is real, but it doesn't give access to a company on this server.
const REFUSALS: Record<IdentityRefusal, string> = {
  no_user: "This sign-in has no user. Disconnect the app and connect again.",
  no_company: "This sign-in has no company. Disconnect the app and connect again to choose one.",
  not_a_member: "You are no longer a member of the company you connected with. Ask its admin, or connect again with another company.",
  unknown_role: "Your role in this company isn't one this server knows. Ask the company's admin to set it to member or admin.",
};

function refuse(reason: IdentityRefusal): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message: REFUSALS[reason] }, id: null },
    { status: 403 },
  );
}

// /mcp, protected as Better Auth's MCP plugin recommends. requireMcpAuth checks the
// bearer token's signature (against this server's own keys in D1), issuer, audience
// and expiry. Without a valid token it answers 401 with a WWW-Authenticate header
// pointing to /.well-known/oauth-protected-resource/mcp, which is how Claude and
// ChatGPT find where to sign in.
//
// `resource` must be passed: its default is the auth base URL, not /mcp, and it must
// equal the `resource` in auth.ts so only tokens issued for this server are accepted.
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const result = await resolveIdentity(claims);
    if (!result.ok) return refuse(result.reason);
    return serveMcp(request, toAuthInfo(request, claims, result.identity));
  },
  { resource: `${env.BETTER_AUTH_URL}/mcp` },
);

export default {
  fetch(request, _env, _ctx) {
    const { pathname } = new URL(request.url);

    // Every method under /api/auth/* goes to Better Auth, the same as the
    // app.all("/api/auth/*", ...) route in Better Auth's docs. Better Auth checks
    // the method itself and returns its own Response (including 404 for an
    // unknown auth path). Checked before /mcp so no other route can take it first.
    if (pathname.startsWith(`${AUTH_BASE_PATH}/`)) {
      return auth.handler(request);
    }

    // OAuth discovery at the root of the site. mcp() serves both documents from
    // auth.handler, which answers these paths before it applies /api/auth:
    // - /.well-known/oauth-protected-resource/mcp (and the bare path): which
    //   authorization server protects /mcp. The 401 from /mcp points here.
    // - /.well-known/oauth-authorization-server/api/auth: that server's endpoints,
    //   including /oauth2/register for Dynamic Client Registration.
    // Any other /.well-known path gets Better Auth's 404.
    if (pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    // The pages that mcp() redirects to (loginPage, consentPage and postLogin.page
    // in auth.ts). They are only shown, so only GET is served; the
    // forms post to /api/auth above.
    if (request.method === "GET" && pathname === "/sign-in") {
      return signInPage();
    }
    if (request.method === "GET" && pathname === "/consent") {
      return consentPage();
    }
    // Where postLogin in auth.ts sends the user to choose the company to connect.
    if (request.method === "GET" && pathname === "/select-company") {
      return selectCompanyPage();
    }

    if (pathname === "/mcp") {
      // A browser's CORS preflight carries no token by design, so it is answered
      // without one. It reaches no tool: the handler replies before building a server.
      if (request.method === "OPTIONS") return serveMcpPreflight(request);
      return protectedMcp(request);
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
