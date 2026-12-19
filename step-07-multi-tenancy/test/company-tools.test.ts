import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../src/claims";
import type { Identity } from "../src/identity";
import { buildTenantEnvelope } from "../src/tenant-context";
import { callToolAs, listTools } from "./helpers";

// The company tools that use only D1 (Better Auth's tables): list_my_companies, invite_member
// and remove_member. The settings tools need Neon and are in test/db/settings.test.ts.
//
// Each call runs as a verified identity through serveMcp, as /mcp does after the token check
// (test/helpers.ts). D1 writes made in this file stay for later tests in it, so each test uses
// its own people.

const ACME = "org-ct-acme";
const BETA = "org-ct-beta";
const now = () => new Date().toISOString();

const admin: Identity = { userId: "ct-admin", orgId: ACME, role: "admin" };
const member: Identity = { userId: "ct-member", orgId: ACME, role: "member" };

async function addUser(id: string, email: string) {
  await env.DB.prepare(`insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 0, ?, ?)`)
    .bind(id, id, email, now(), now())
    .run();
}
async function addMember(id: string, orgId: string, userId: string, role: string) {
  await env.DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)").bind(id, orgId, userId, role, now()).run();
}
async function membership(userId: string, orgId: string) {
  return env.DB.prepare("select role from member where userId = ? and organizationId = ?").bind(userId, orgId).first<{ role: string }>();
}
const text = (reply: Awaited<ReturnType<typeof callToolAs>>) => reply.result?.content[0]?.text ?? reply.error?.message ?? "";

beforeAll(async () => {
  await env.DB.batch([
    env.DB.prepare("insert into organization (id, name, slug, createdAt) values (?, ?, ?, ?)").bind(ACME, "Acme Traders", "ct-acme", now()),
    env.DB.prepare("insert into organization (id, name, slug, createdAt) values (?, ?, ?, ?)").bind(BETA, "Beta Retail", "ct-beta", now()),
  ]);
  await addUser(admin.userId, "admin@acme.test");
  await addUser(member.userId, "member@acme.test");
  await addMember("ct-m-admin", ACME, admin.userId, "admin");
  await addMember("ct-m-member", ACME, member.userId, "member");
  // The admin also belongs to Beta, as a member there.
  await addMember("ct-m-admin-beta", BETA, admin.userId, "member");
});

describe("the company tools on offer", () => {
  it("annotates the reads as read-only, and remove_member as destructive", async () => {
    const { tools } = await listTools();
    const byName = new Map(tools.map((t) => [t.name, t.annotations]));
    expect(byName.get("list_my_companies")).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get("get_company_settings")).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get("update_company_settings")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(byName.get("invite_member")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(byName.get("remove_member")).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("takes no company, user, role or tier as input", async () => {
    const { tools } = await listTools();
    const company = tools.filter((t) =>
      ["list_my_companies", "get_company_settings", "update_company_settings", "invite_member", "remove_member"].includes(t.name),
    ) as { name: string; inputSchema?: { properties?: object } }[];
    expect(company).toHaveLength(5);
    for (const tool of company) {
      const names = Object.keys(tool.inputSchema?.properties ?? {});
      for (const forbidden of ["orgId", "organizationId", "companyId", "userId", "tenant", "role", "tier"]) {
        expect(names, `${tool.name} offers '${forbidden}'`).not.toContain(forbidden);
      }
    }
  });
});

describe("list_my_companies", () => {
  it("lists the caller's own companies, marks the current one and says how to switch", async () => {
    const reply = await callToolAs(admin, "list_my_companies", {});
    expect(reply.result?.isError).toBeUndefined();
    const { companies, count } = reply.result!.structuredContent as { companies: { name: string; role: string; current: boolean }[]; count: number };
    expect(count).toBe(2);
    expect(companies).toEqual(
      expect.arrayContaining([
        { name: "Acme Traders", role: "admin", current: true },
        { name: "Beta Retail", role: "member", current: false },
      ]),
    );
    expect(text(reply)).toMatch(/disconnect this app and connect again/);
  });

  it("does not list companies the caller does not belong to", async () => {
    const reply = await callToolAs(member, "list_my_companies", {});
    const { companies } = reply.result!.structuredContent as { companies: { name: string }[] };
    expect(companies.map((c) => c.name)).toEqual(["Acme Traders"]);
    expect(text(reply)).not.toContain("Beta Retail");
  });

  it("ignores another company or user named in the arguments", async () => {
    const reply = await callToolAs(member, "list_my_companies", { orgId: BETA, userId: admin.userId });
    expect(JSON.stringify(reply)).not.toContain("Beta Retail");
  });
});

describe("invite_member", () => {
  it("refuses a member with a 403 and writes nothing", async () => {
    const reply = await callToolAs(member, "invite_member", { email: "new@acme.test" });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(/^403 Forbidden/);
    const invites = await env.DB.prepare("select count(*) as n from invitation where email = ?").bind("new@acme.test").first<{ n: number }>();
    expect(invites!.n).toBe(0);
  });

  it("lets an admin invite someone to the admin's own company, as a member", async () => {
    const reply = await callToolAs(admin, "invite_member", { email: "  New.Person@Acme.TEST " });
    expect(reply.result?.isError, text(reply)).toBeUndefined();
    expect(text(reply)).toMatch(/sends no email/);
    const row = await env.DB.prepare("select organizationId, email, role, status, inviterId from invitation where email = ?")
      .bind("new.person@acme.test")
      .first<Record<string, string>>();
    expect(row).toEqual({ organizationId: ACME, email: "new.person@acme.test", role: "member", status: "pending", inviterId: admin.userId });
  });

  it("refuses a second open invitation for the same email", async () => {
    await callToolAs(admin, "invite_member", { email: "twice@acme.test" });
    const reply = await callToolAs(admin, "invite_member", { email: "twice@acme.test" });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(/already has an open invitation/);
  });

  it("refuses to invite someone who is already a member", async () => {
    const reply = await callToolAs(admin, "invite_member", { email: "member@acme.test" });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(/already a member/);
  });

  it("refuses something that is not an email address before anything runs", async () => {
    const reply = await callToolAs(admin, "invite_member", { email: "not-an-email" });
    expect(reply.error?.message ?? text(reply)).toMatch(/Invalid arguments|email/);
  });

  it("ignores another company named in the arguments: the invitation is for the caller's company", async () => {
    await callToolAs(admin, "invite_member", { email: "routed@acme.test", orgId: BETA, organizationId: BETA });
    const row = await env.DB.prepare("select organizationId from invitation where email = ?").bind("routed@acme.test").first<{ organizationId: string }>();
    expect(row?.organizationId ?? ACME).toBe(ACME);
  });
});

describe("remove_member", () => {
  it("refuses a member with a 403 and removes nobody", async () => {
    const reply = await callToolAs(member, "remove_member", { email: "admin@acme.test" });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(/^403 Forbidden/);
    expect(await membership(admin.userId, ACME)).toEqual({ role: "admin" });
  });

  it("removes a member of the admin's own company only, and they are refused on their next request", async () => {
    await addUser("ct-leaver", "leaver@acme.test");
    await addMember("ct-m-leaver", ACME, "ct-leaver", "member");
    await addMember("ct-m-leaver-beta", BETA, "ct-leaver", "member");
    const leaverClaims = { sub: "ct-leaver", [ORG_CLAIM]: ACME };
    const stubTier = async () => "shared" as const;
    expect(await buildTenantEnvelope(leaverClaims, stubTier)).toMatchObject({ ok: true });

    const reply = await callToolAs(admin, "remove_member", { email: "leaver@acme.test" });
    expect(reply.result?.isError, text(reply)).toBeUndefined();
    expect(text(reply)).toMatch(/lose(s)? access to it on their next request/);

    expect(await membership("ct-leaver", ACME)).toBeNull();
    // Their membership of another company is untouched.
    expect(await membership("ct-leaver", BETA)).toEqual({ role: "member" });
    // The same token, on its next request, no longer has a tenant context for Acme.
    expect(await buildTenantEnvelope(leaverClaims, stubTier)).toEqual({ ok: false, reason: "not_a_member" });
  });

  it("does not let an admin remove themselves", async () => {
    const reply = await callToolAs(admin, "remove_member", { email: "admin@acme.test" });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(/cannot remove yourself/);
    expect(await membership(admin.userId, ACME)).toEqual({ role: "admin" });
  });

  it("gives the same answer for an unknown email and for someone in another company only", async () => {
    await addUser("ct-beta-only", "beta-only@beta.test");
    await addMember("ct-m-beta-only", BETA, "ct-beta-only", "member");
    const unknown = text(await callToolAs(admin, "remove_member", { email: "nobody@nowhere.test" }));
    const otherCompany = text(await callToolAs(admin, "remove_member", { email: "beta-only@beta.test" }));
    expect(unknown).toMatch(/No member of this company/);
    expect(otherCompany).toBe(unknown);
    expect(await membership("ct-beta-only", BETA)).toEqual({ role: "member" });
  });

  it("removes another admin when one admin remains", async () => {
    await addUser("ct-admin-2", "admin2@acme.test");
    await addMember("ct-m-admin-2", ACME, "ct-admin-2", "admin");
    const reply = await callToolAs(admin, "remove_member", { email: "admin2@acme.test" });
    expect(reply.result?.isError, text(reply)).toBeUndefined();
    expect(await membership("ct-admin-2", ACME)).toBeNull();
  });
});
