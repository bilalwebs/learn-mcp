import type { AuthInfo } from "@modelcontextprotocol/server";
import { ORG_CLAIM } from "./claims";
import { withConnection } from "./db/client";
import { readPlacement, sharedConnectionString, type Tier } from "./db/router";
import { resolveIdentity, type IdentityRefusal } from "./identity";
import { isTenantId, type TenantEnvelope } from "./tenant-scope";

// The per-request tenant context: who is calling, for which company, in which role and on
// which tier, built once per request from the verified access token and the databases.
//
// Every value comes from the authenticated identity, never from tool input or anything else
// the client sends:
//   - userId: the token's `sub` claim (the token's signature, issuer, audience and expiry are
//     already checked by requireMcpAuth before this runs)
//   - orgId:  the token's ORG_CLAIM, the company the user chose when they connected
//   - role:   re-read from the D1 member table now (resolveIdentity), not taken from the token,
//             so a removed member or a demoted admin loses access on their next call
//   - tier:   read from the tenants table in the shared database, for that company only
//
// The token carries no role, so "the role has changed" is handled by never trusting an old
// one: the role in the envelope is always the one in D1 at this moment.

// Why a verified token still gets no tenant context. The first four come from resolveIdentity.
export type TenantRefusal = IdentityRefusal | "invalid_user" | "invalid_company";

export type TenantContextResult = { ok: true; envelope: TenantEnvelope } | { ok: false; reason: TenantRefusal };

// How the builder finds a company's tier. The default reads the database; tests may pass their own.
export type TierLookup = (orgId: string) => Promise<Tier>;

// Read one company's tier from the tenants table in the shared database, in a read-only
// transaction with that company set, so row-level security lets it see only its own row.
// A company with no row is on the shared tier (readPlacement).
export async function lookupTier(orgId: string): Promise<Tier> {
  return withConnection(sharedConnectionString(), async (db) => {
    await db.query("BEGIN READ ONLY");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const placement = await readPlacement(db, orgId);
      await db.query("COMMIT");
      return placement.tier;
    } catch (err) {
      await db.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

export async function buildTenantEnvelope(claims: Record<string, unknown>, lookup: TierLookup = lookupTier): Promise<TenantContextResult> {
  // Refuse a malformed ID before it reaches any database or any tenant-scoped name. A missing
  // one is left to resolveIdentity, which reports it as no_user or no_company.
  if (claims.sub !== undefined && claims.sub !== "" && !isTenantId(claims.sub)) return { ok: false, reason: "invalid_user" };
  const org = claims[ORG_CLAIM];
  if (org !== undefined && org !== "" && !isTenantId(org)) return { ok: false, reason: "invalid_company" };

  // Is this user still a member of this company, and with which role, right now? The member
  // row references the organization (ON DELETE CASCADE), so a deleted company has no members
  // and is refused here as not_a_member.
  const identity = await resolveIdentity(claims);
  if (!identity.ok) return { ok: false, reason: identity.reason };

  // Only after membership is confirmed: which database the company's data lives in. A failure
  // here is an outage, not a refusal, so it is thrown and the request fails rather than
  // guessing a tier.
  const tier = await lookup(identity.identity.orgId);

  const { orgId, userId, role } = identity.identity;
  // Frozen: this one object is the request's tenant context from here on, and nothing later in
  // the request (a tool, a resource, a prompt) may change it.
  return { ok: true, envelope: Object.freeze({ orgId, userId, role, tier }) };
}

// The tenant context travels with the request inside its AuthInfo, which the MCP SDK hands to
// the server factory and to every tool, resource and prompt handler (ctx.http.authInfo). Only
// the protected /mcp route sets it (src/index.ts), after buildTenantEnvelope; nothing a client
// sends can reach this field.
export function attachTenant(authInfo: AuthInfo, envelope: TenantEnvelope): AuthInfo {
  return { ...authInfo, extra: { ...authInfo.extra, tenant: envelope } };
}

const ROLES: readonly string[] = ["admin", "member"];
const TIERS: readonly string[] = ["shared", "enterprise"];

// Read the request's tenant context back. It returns the very object buildTenantEnvelope made,
// never a copy and never a new one. A missing or malformed context means the request did not
// come through /mcp's check, which is a bug: fail closed.
export function tenantFromAuthInfo(authInfo: AuthInfo | undefined): TenantEnvelope {
  const tenant = authInfo?.extra?.tenant as Partial<TenantEnvelope> | undefined;
  const valid =
    typeof tenant === "object" &&
    tenant !== null &&
    Object.isFrozen(tenant) &&
    isTenantId(tenant.orgId) &&
    isTenantId(tenant.userId) &&
    typeof tenant.role === "string" &&
    ROLES.includes(tenant.role) &&
    typeof tenant.tier === "string" &&
    TIERS.includes(tenant.tier);
  if (!valid) throw new Error("MCP request reached the server without a verified tenant context");
  return tenant as TenantEnvelope;
}
