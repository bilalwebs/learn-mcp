import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { ORG_CLAIM } from "./claims";

// The whole Better Auth configuration, in one function with no Worker-only imports.
// It is called in two places, so both always use exactly the same plugins:
// - src/auth.ts, inside the Worker, with the D1 binding and the real secret;
// - auth-cli.ts, in Node, where `npx auth generate` reads it to write the D1 schema.
export interface AuthSettings {
  // The public origin of this Worker: https://learn-mcp-step-04.bilalwebs.workers.dev
  // when deployed, http://localhost:8787 locally (from .dev.vars).
  baseURL: string;
  // Signs and encrypts session cookies and other auth records.
  secret: string;
  // D1 in the Worker; an in-memory SQLite database for schema generation.
  database: BetterAuthOptions["database"];
}

export function createAuth({ baseURL, secret, database }: AuthSettings) {
  const auth = betterAuth({
    // Better Auth builds its own URLs from this, and serves its routes under
    // /api/auth by default.
    baseURL,

    // A Wrangler secret when deployed and a git-ignored .dev.vars value locally;
    // never in code or git.
    secret,

    // Auth data only. Better Auth accepts a D1 binding directly. Its tables come
    // from the migrations in migrations/, generated from this configuration.
    database,

    // Sign-in with an email address and a password. No verification email is sent,
    // because this learning server sends no email (requireEmailVerification stays at
    // its default, false). Passwords are hashed by Better Auth before they are stored.
    emailAndPassword: {
      enabled: true,
    },

    // Turns off the JWT plugin's /api/auth/token route. It hands out session JWTs
    // signed with the same key as the OAuth access tokens, so a resource server
    // checking only issuer and audience could wrongly accept one.
    disabledPaths: ["/token"],

    // Every user belongs to a company. When a session is created (each sign-in,
    // including the automatic one after sign-up), a user with no company gets a
    // personal one, and the session's active company is set. This is Better Auth's
    // documented way to set the initial active organization (organization plugin
    // docs), with createOrganization called server-side for that user.
    //
    // D1 has no transactions, so if creating the company fails, the sign-in fails
    // with it and the next sign-in tries again; no session ever exists without a
    // company to choose.
    databaseHooks: {
      session: {
        create: {
          // The return type is written out because this hook calls auth.api, and
          // TypeScript can't infer auth's type from a callback that uses auth itself.
          before: async (session, ctx): Promise<{ data: typeof session }> => {
            const adapter = ctx?.context.adapter ?? (await auth.$context).adapter;
            const existing = await adapter.findOne<{ organizationId: string }>({
              model: "member",
              where: [{ field: "userId", value: session.userId }],
            });
            if (existing) {
              return { data: { ...session, activeOrganizationId: existing.organizationId } };
            }

            // First sign-in: no session headers are passed, so the company is created
            // for session.userId, who becomes its admin (creatorRole below).
            const personal = await auth.api.createOrganization({
              body: {
                name: "Personal company",
                slug: `personal-${session.userId}`,
                userId: session.userId,
              },
            });
            if (!personal) throw new APIError("INTERNAL_SERVER_ERROR", { message: "Could not create a company." });
            return { data: { ...session, activeOrganizationId: personal.id } };
          },
        },
      },
    },

    plugins: [
      // Signs the access tokens with a key pair kept in D1 and publishes the public
      // keys at /api/auth/jwks, which the /mcp token check uses.
      // disableSettingJwtHeader stops ordinary session responses from also carrying a
      // signed JWT.
      jwt({ disableSettingJwtHeader: true }),

      // The OAuth 2.1 authorization server for MCP clients. It is the OAuth provider
      // itself, so no separate oauthProvider() plugin is added.
      mcp({
        // Pages on this Worker where a person signs in and approves the AI app
        // (src/pages.ts). Better Auth has no built-in UI.
        loginPage: "/sign-in",
        consentPage: "/consent",
        // The exact identifier of this MCP server. Every access token is issued for
        // it (its audience), so a token meant for any other server is refused.
        resource: `${baseURL}/mcp`,
        // Only the browser sign-in flow and token refresh. The default also allows
        // client_credentials (sign-in by a machine with no person), which this server
        // does not need.
        grantTypes: ["authorization_code", "refresh_token"],
        // mcp() defaults to 30 seconds, in which a stolen refresh token could be
        // reused. 0 keeps refresh-token rotation strict.
        refreshTokenReuseInterval: 0,
        // Client registration: Dynamic Client Registration (DCR) is enabled, so MCP
        // clients such as Claude and ChatGPT can register themselves at
        // /api/auth/oauth2/register without a session. CIMD (cimd()) is
        // intentionally deferred until a secure Workers-compatible transport is
        // available (see NOTES.md). "infer" lets a client's redirect URIs decide
        // whether it is a web or a native app.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",

        // Choosing the company when the user connects (Better Auth's documented
        // "post-login screen" for picking an organization). After sign-in and before
        // consent, a user whose session has no company they belong to, or who
        // belongs to several, is sent to /select-company. The choice becomes the
        // consent's reference, and customAccessTokenClaims below puts it in the
        // access token.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, session, isContinuation }): Promise<boolean> => {
            // The user's companies, read from the member table by user ID. Not
            // auth.api.listOrganizations({ headers }) as in the docs' example: right
            // after sign-in, the request's headers don't carry the new session cookie
            // yet, so that call answers 401 and the flow stops.
            const { adapter } = await auth.$context;
            const memberships = await adapter.findMany<{ organizationId: string }>({
              model: "member",
              where: [{ field: "userId", value: user.id }],
            });
            // isContinuation doesn't prove a choice was made, so always check that
            // the session's active company is one the user belongs to.
            if (!memberships.some((m) => m.organizationId === session.activeOrganizationId)) return true;
            return !isContinuation && memberships.length > 1;
          },
          consentReferenceId: ({ session }) => {
            const orgId = session.activeOrganizationId;
            // Every token for this server needs a company: refuse rather than issue
            // one without it. Better Auth doesn't check this for us.
            if (typeof orgId !== "string" || orgId.length === 0) {
              throw new APIError("BAD_REQUEST", { message: "Choose a company before connecting." });
            }
            return orgId;
          },
        },

        // Writes the chosen company into every access token, under ORG_CLAIM. The
        // /mcp route reads it from the verified token, never from a tool argument,
        // and re-checks membership and role in D1 on every request.
        customAccessTokenClaims: ({ referenceId }) => {
          if (!referenceId) {
            throw new APIError("BAD_REQUEST", { message: "This connection has no company." });
          }
          return { [ORG_CLAIM]: referenceId };
        },
      }),

      // Companies (tenants), their members and roles. Whoever creates a company
      // becomes its admin (the plugin's default would be "owner"); everyone else is a
      // member.
      organization({
        creatorRole: "admin",
      }),
    ],
  });
  return auth;
}
