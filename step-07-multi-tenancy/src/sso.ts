import { APIError } from "better-auth/api";
import { z } from "zod";
import { auth } from "./auth";

// Per-company single sign-on (README build step 6): an admin links their company's own OIDC
// identity provider, so its staff sign in through it and land in that company as members
// (organizationProvisioning in create-auth.ts).
//
// Registration goes through Better Auth's SSO plugin (auth.api.registerSSOProvider), which
// needs the admin's signed-in browser session, so it runs from a signed-in page of this server,
// never from an MCP tool. On top of the plugin's own checks, this module makes sure that:
//   - every provider is linked to exactly one company: there are no global providers;
//   - that company is the one the admin's session is in, never one named in the input;
//   - the caller is an admin of that company, re-read from D1 for this request;
//   - every failure comes back as a short reason, never a raw database or plugin error.
//
// Only OIDC. The provider's endpoints come from its discovery document, which the plugin
// fetches only from origins listed in trustedOrigins (create-auth.ts).

// What the admin types into the setup page. No company field: the company comes from the
// session. The client secret is stored by the plugin in D1's ssoProvider table.
export const SsoRegistrationSchema = z.object({
  // Part of the callback URL (/api/auth/sso/callback/<providerId>), so kept URL-safe.
  providerId: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{2,62}$/, "Use 3 to 63 lower-case letters, digits or hyphens."),
  // The identity provider's issuer, exactly as its discovery document gives it.
  issuer: z
    .string()
    .trim()
    .max(2048)
    .url()
    .refine((value) => value.startsWith("https://"), "The issuer must be an https:// URL."),
  // One bare email domain, such as retailer.example. Staff whose email is at this domain
  // are sent to this provider when they sign in with their company.
  domain: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "Use one email domain, such as example.com."),
  clientId: z.string().trim().min(1).max(512),
  clientSecret: z.string().min(1).max(2048),
});
export type SsoRegistrationInput = z.infer<typeof SsoRegistrationSchema>;

export type SsoRegistrationFailure =
  | "not_signed_in"
  | "no_company"
  | "not_admin"
  | "invalid_input"
  | "provider_id_taken"
  | "discovery_failed"
  | "registration_failed";

export type SsoRegistrationResult =
  | {
      ok: true;
      provider: {
        providerId: string;
        issuer: string;
        domain: string;
        organizationId: string;
        // The URL to register at the identity provider as the redirect (callback) URI.
        redirectURI: string;
      };
    }
  // fields: which inputs were wrong (names only, never their values), for invalid_input.
  | { ok: false; reason: SsoRegistrationFailure; fields?: string[] };

// A short sentence for each reason, for the setup page. Nothing here comes from the database.
export const SSO_REGISTRATION_MESSAGES: Record<SsoRegistrationFailure, string> = {
  not_signed_in: "Sign in first, then open this page again.",
  no_company: "Your session has no company. Sign in again and choose the company to set up.",
  not_admin: "Only an admin of this company can set up single sign-on.",
  invalid_input: "Some fields are not valid. Check them and try again.",
  provider_id_taken: "That provider ID is already in use. Choose another one.",
  discovery_failed:
    "Could not read the identity provider's settings from its issuer URL. Check the issuer, and ask the server's operator to trust that identity provider.",
  registration_failed: "Single sign-on could not be set up. Try again, or contact the server's operator.",
};

interface MemberRow {
  role: string;
}

// A member's role can be a comma-separated list, as in invitations.ts.
function hasAdminRole(role: string): boolean {
  return role
    .split(",")
    .map((r) => r.trim())
    .includes("admin");
}

// Register an OIDC identity provider for the company the signed-in admin is working in.
// `request` carries the admin's session cookie; `input` is the untrusted form data.
export async function registerCompanySsoProvider(request: Request, input: unknown): Promise<SsoRegistrationResult> {
  // 1. Who is asking, and in which company. Both come from the session, never the input.
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  if (!session) return { ok: false, reason: "not_signed_in" };
  const organizationId = session.session.activeOrganizationId;
  // No company means no provider at all: a provider without one would be global.
  if (typeof organizationId !== "string" || organizationId.length === 0) return { ok: false, reason: "no_company" };

  // 2. An admin of THAT company, read from D1 now, so a demoted admin is refused at once.
  const { adapter } = await auth.$context;
  const membership = await adapter.findOne<MemberRow>({
    model: "member",
    where: [
      { field: "userId", value: session.user.id },
      { field: "organizationId", value: organizationId },
    ],
  });
  if (!membership || !hasAdminRole(membership.role)) return { ok: false, reason: "not_admin" };

  // 3. The form, checked before anything is sent to the plugin.
  const parsed = SsoRegistrationSchema.safeParse(input);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? "form")))];
    return { ok: false, reason: "invalid_input", fields };
  }
  const { providerId, issuer, domain, clientId, clientSecret } = parsed.data;

  // 4. Register it, always linked to the session's company. The plugin checks again that the
  // caller is an owner or admin of organizationId, and providersLimit (create-auth.ts) that
  // they are an admin at all.
  try {
    const created = await auth.api.registerSSOProvider({
      body: {
        providerId,
        issuer,
        domain,
        organizationId,
        oidcConfig: { clientId, clientSecret },
      },
      headers: request.headers,
    });
    const redirectURI = typeof created?.redirectURI === "string" ? created.redirectURI : "";
    return { ok: true, provider: { providerId, issuer, domain, organizationId, redirectURI } };
  } catch (err) {
    return { ok: false, reason: failureReason(err) };
  }
}

// Turn the plugin's error into one of our reasons. The raw error is logged (it holds no secret:
// the plugin's messages name codes and fields, not values), and never returned.
function failureReason(err: unknown): SsoRegistrationFailure {
  if (!(err instanceof APIError)) {
    console.error("SSO registration failed:", err instanceof Error ? err.message : "unknown error");
    return "registration_failed";
  }
  const body = (err.body ?? {}) as { code?: unknown; message?: unknown };
  const code = typeof body.code === "string" ? body.code.toLowerCase() : "";
  const message = typeof body.message === "string" ? body.message.toLowerCase() : "";
  console.error("SSO registration refused:", err.statusCode, code || message);

  if (err.statusCode === 401) return "not_signed_in";
  if (err.statusCode === 403) return "not_admin";
  if (code.startsWith("discovery_") || message.includes("discovery")) return "discovery_failed";
  if (err.statusCode === 409 || err.statusCode === 422 || message.includes("already exists")) return "provider_id_taken";
  return "registration_failed";
}
