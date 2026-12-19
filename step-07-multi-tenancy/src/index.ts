import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { auth } from "./auth";
import { serveMcpPreflight } from "./mcp";
import { handleVerifiedMcp } from "./mcp-request";
import { acceptInvitationPage, consentPage, selectCompanyPage, signInPage, ssoSetupPage } from "./pages";

// Better Auth serves every one of its routes under this base path (its default):
// sign-up and sign-in, sessions, organizations, /jwks and the mcp() OAuth endpoints
// such as /oauth2/authorize, /oauth2/token and /oauth2/register.
const AUTH_BASE_PATH = "/api/auth";

// /mcp, protected as Better Auth's MCP plugin recommends. requireMcpAuth checks the
// bearer token's signature (against this server's own keys in D1), issuer, audience
// and expiry. Without a valid token it answers 401 with a WWW-Authenticate header
// pointing to /.well-known/oauth-protected-resource/mcp, which is how Claude and
// ChatGPT find where to sign in.
//
// `resource` must be passed: its default is the auth base URL, not /mcp, and it must
// equal the `resource` in auth.ts so only tokens issued for this server are accepted.
//
// After the token check, src/mcp-request.ts builds the request's tenant context once and
// serves the request (or refuses it with a 403).
const protectedMcp = requireMcpAuth(auth, (request, claims) => handleVerifiedMcp(request, claims), {
  resource: `${env.BETTER_AUTH_URL}/mcp`,
});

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
    // Where an invited person accepts an invitation (invite_member). GET shows it with an
    // Accept button; that button's form POSTs back here. The page checks the signed-in
    // session and the email match itself (src/pages.ts, src/invitations.ts).
    if ((request.method === "GET" || request.method === "POST") && pathname === "/accept-invitation") {
      return acceptInvitationPage(request);
    }
    // Where a company admin links the company's own identity provider (single sign-on). GET
    // shows the form; it POSTs back here. The page checks the session, the admin role and the
    // POST's Origin itself, and registers through src/sso.ts (src/pages.ts).
    if ((request.method === "GET" || request.method === "POST") && pathname === "/sso-setup") {
      return ssoSetupPage(request);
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
