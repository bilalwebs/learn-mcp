import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../src/claims";
import { buildTenantEnvelope, lookupTier, type TierLookup } from "../src/tenant-context";
import { adminSql, pointAtTestDatabaseAsRestrictedRole, testDb } from "./db/support";

// The per-request tenant context builder. Membership and role come from the test D1 database
// (the auth migrations are applied by test/apply-migrations.ts). The tier comes from a stand-in
// lookup in the first block, and from the real tenants table in the second.

const ORG = "org-ctx-acme";
const OTHER_ORG = "org-ctx-beta";
const ADMIN = "user-ctx-admin";
const MEMBER = "user-ctx-member";
const OUTSIDER = "user-ctx-outsider";

const claimsFor = (userId: unknown, orgId: unknown) => ({ sub: userId, [ORG_CLAIM]: orgId });

// Records which companies it was asked about, so a test can check it was (or was not) called.
function stubLookup(tier: "shared" | "enterprise" = "shared") {
  const asked: string[] = [];
  const lookup: TierLookup = async (orgId) => {
    asked.push(orgId);
    return tier;
  };
  return { lookup, asked };
}

async function setRole(userId: string, role: string) {
  await env.DB.prepare("update member set role = ? where userId = ? and organizationId = ?").bind(role, userId, ORG).run();
}

beforeAll(async () => {
  const now = new Date().toISOString();
  const user = (id: string, email: string) =>
    env.DB.prepare(`insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 0, ?, ?)`).bind(id, id, email, now, now);
  await env.DB.batch([
    env.DB.prepare("insert into organization (id, name, slug, createdAt) values (?, ?, ?, ?)").bind(ORG, "Acme", "ctx-acme", now),
    env.DB.prepare("insert into organization (id, name, slug, createdAt) values (?, ?, ?, ?)").bind(OTHER_ORG, "Beta", "ctx-beta", now),
    user(ADMIN, "admin@ctx.test"),
    user(MEMBER, "member@ctx.test"),
    user(OUTSIDER, "outsider@ctx.test"),
    env.DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)").bind("ctx-m-admin", ORG, ADMIN, "admin", now),
    env.DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)").bind("ctx-m-member", ORG, MEMBER, "member", now),
    // The outsider belongs to the other company only.
    env.DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)").bind("ctx-m-outsider", OTHER_ORG, OUTSIDER, "member", now),
  ]);
});

describe("buildTenantEnvelope", () => {
  it("builds the envelope from the token, the member table and the tier", async () => {
    const { lookup, asked } = stubLookup("enterprise");
    const result = await buildTenantEnvelope(claimsFor(ADMIN, ORG), lookup);
    expect(result).toEqual({ ok: true, envelope: { orgId: ORG, userId: ADMIN, role: "admin", tier: "enterprise" } });
    expect(asked).toEqual([ORG]);
  });

  it("takes the role from the member table, not from anything in the token", async () => {
    // A token that claims to be an admin: the claim is ignored, D1 says member.
    const result = await buildTenantEnvelope({ ...claimsFor(MEMBER, ORG), role: "admin" }, stubLookup().lookup);
    expect(result).toMatchObject({ ok: true, envelope: { role: "member" } });
  });

  it("ignores extra values in the claims, such as another company's tier or user", async () => {
    const result = await buildTenantEnvelope({ ...claimsFor(MEMBER, ORG), tier: "enterprise", userId: ADMIN, orgId: OTHER_ORG }, stubLookup("shared").lookup);
    expect(result).toEqual({ ok: true, envelope: { orgId: ORG, userId: MEMBER, role: "member", tier: "shared" } });
  });

  it("uses the current role on every request, so a demotion takes effect on the next call", async () => {
    try {
      await setRole(ADMIN, "member");
      expect(await buildTenantEnvelope(claimsFor(ADMIN, ORG), stubLookup().lookup)).toMatchObject({ ok: true, envelope: { role: "member" } });
    } finally {
      await setRole(ADMIN, "admin");
    }
    expect(await buildTenantEnvelope(claimsFor(ADMIN, ORG), stubLookup().lookup)).toMatchObject({ ok: true, envelope: { role: "admin" } });
  });

  it("refuses a member who has been removed, on the next call", async () => {
    await env.DB.prepare("delete from member where id = ?").bind("ctx-m-member").run();
    try {
      const { lookup, asked } = stubLookup();
      expect(await buildTenantEnvelope(claimsFor(MEMBER, ORG), lookup)).toEqual({ ok: false, reason: "not_a_member" });
      expect(asked).toEqual([]);
    } finally {
      await env.DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)")
        .bind("ctx-m-member", ORG, MEMBER, "member", new Date().toISOString())
        .run();
    }
  });

  it("refuses a user for a company they do not belong to", async () => {
    expect(await buildTenantEnvelope(claimsFor(OUTSIDER, ORG), stubLookup().lookup)).toEqual({ ok: false, reason: "not_a_member" });
  });

  it("refuses a company that does not exist", async () => {
    expect(await buildTenantEnvelope(claimsFor(ADMIN, "org-ctx-nowhere"), stubLookup().lookup)).toEqual({ ok: false, reason: "not_a_member" });
  });

  it("refuses a role the server does not know", async () => {
    try {
      await setRole(MEMBER, "owner");
      expect(await buildTenantEnvelope(claimsFor(MEMBER, ORG), stubLookup().lookup)).toEqual({ ok: false, reason: "unknown_role" });
    } finally {
      await setRole(MEMBER, "member");
    }
  });

  it.each([
    ["no user", undefined, ORG, "no_user"],
    ["no company", ADMIN, undefined, "no_company"],
    ["a user ID with the separator in it", "user:ctx-admin", ORG, "invalid_user"],
    ["a user ID that is not text", 42, ORG, "invalid_user"],
    ["a company ID that forges another company's prefix", ADMIN, "org-ctx-acme:user:x", "invalid_company"],
    ["a company ID with a space", ADMIN, "org ctx", "invalid_company"],
    ["a company ID that is not text", ADMIN, { id: ORG }, "invalid_company"],
  ])("refuses %s, before any tier lookup", async (_label, userId, orgId, reason) => {
    const { lookup, asked } = stubLookup();
    expect(await buildTenantEnvelope(claimsFor(userId, orgId), lookup)).toEqual({ ok: false, reason });
    expect(asked).toEqual([]);
  });

  it("fails the request, rather than guessing a tier, when the tier cannot be read", async () => {
    const failing: TierLookup = async () => {
      throw new Error("database unavailable");
    };
    await expect(buildTenantEnvelope(claimsFor(ADMIN, ORG), failing)).rejects.toThrow("database unavailable");
  });
});

// The real tier lookup, against the tenants table of the run's throwaway database, as the
// restricted role (no BYPASSRLS), the way the Worker's connector reads it.
describe.skipIf(!testDb)("lookupTier against a real database", () => {
  const ENTERPRISE = "org-ctx-enterprise";

  beforeAll(async () => {
    pointAtTestDatabaseAsRestrictedRole();
    await adminSql("INSERT INTO public.tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE')", [ENTERPRISE]);
  });

  afterAll(async () => {
    if (!testDb) return;
    await adminSql("DELETE FROM public.tenants WHERE org_id = $1", [ENTERPRISE]);
  });

  it("reads an enterprise company's tier from the tenants table", async () => {
    expect(await lookupTier(ENTERPRISE)).toBe("enterprise");
  });

  it("puts a company with no tenants row on the shared tier", async () => {
    expect(await lookupTier("org-ctx-no-row")).toBe("shared");
  });

  it("builds the envelope with the tier from the database", async () => {
    // ORG is not in the tenants table, so it is on the shared tier.
    expect(await buildTenantEnvelope(claimsFor(ADMIN, ORG))).toEqual({ ok: true, envelope: { orgId: ORG, userId: ADMIN, role: "admin", tier: "shared" } });
  });
});
