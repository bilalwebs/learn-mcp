import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";
import { auth } from "./auth";
import { ORG_CLAIM } from "./claims";

// Who is calling: resolved once per /mcp request, after requireMcpAuth has verified
// the access token's signature, issuer, audience (this server's /mcp) and expiry.
//
// - userId comes from the token's `sub` claim.
// - orgId (the company) comes from the token's ORG_CLAIM, set when the user
//   connected. Never from a tool argument or a header the client chooses.
// - role is looked up in the D1 member table on every request, so removing or
//   demoting someone takes effect on their next call, not when the token expires.

const RoleSchema = z.enum(["admin", "member"]);
export type Role = z.infer<typeof RoleSchema>;

const IdentitySchema = z.object({
  userId: z.string().min(1),
  orgId: z.string().min(1),
  role: RoleSchema,
});
export type Identity = z.infer<typeof IdentitySchema>;

// Why a verified token still doesn't get access. Each one maps to a clear message.
export type IdentityRefusal = "no_user" | "no_company" | "not_a_member" | "unknown_role";

export type IdentityResult = { ok: true; identity: Identity } | { ok: false; reason: IdentityRefusal };

// Better Auth stores a member's roles as one string, comma-separated when there are
// several. Admin wins over member. Any other value is refused rather than guessed.
function parseRole(stored: string): Role | undefined {
  const roles = stored.split(",").map((r) => r.trim());
  if (roles.includes("admin")) return "admin";
  if (roles.includes("member")) return "member";
  return undefined;
}

export async function resolveIdentity(claims: Record<string, unknown>): Promise<IdentityResult> {
  const userId = claims.sub;
  if (typeof userId !== "string" || userId.length === 0) return { ok: false, reason: "no_user" };

  const orgId = claims[ORG_CLAIM];
  if (typeof orgId !== "string" || orgId.length === 0) return { ok: false, reason: "no_company" };

  // Read through Better Auth's own database adapter, so the table and column names
  // always match the schema Better Auth generated ("member", "userId", ...).
  const { adapter } = await auth.$context;
  const member = await adapter.findOne<{ role: string }>({
    model: "member",
    where: [
      { field: "userId", value: userId },
      { field: "organizationId", value: orgId },
    ],
  });
  if (!member) return { ok: false, reason: "not_a_member" };

  const role = parseRole(member.role);
  if (!role) return { ok: false, reason: "unknown_role" };

  return { ok: true, identity: { userId, orgId, role } };
}

// The MCP SDK passes AuthInfo through to the server factory for each request. The
// standard fields describe the verified token; `extra.identity` carries who it is.
export function toAuthInfo(request: Request, claims: Record<string, unknown>, identity: Identity): AuthInfo {
  // requireMcpAuth has already checked this header, so the token is present.
  const token = request.headers.get("authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
  return {
    token,
    clientId: typeof claims.azp === "string" ? claims.azp : "",
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
    ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
    extra: { identity },
  };
}

// Read the identity back out in the server factory. It is only ever set by the
// protected /mcp route, so a missing or malformed value is a bug: fail closed.
export function identityFromAuthInfo(authInfo: AuthInfo | undefined): Identity {
  const parsed = IdentitySchema.safeParse(authInfo?.extra?.identity);
  if (!parsed.success) throw new Error("MCP request reached the server without a verified identity");
  return parsed.data;
}
