import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../src/identity";
import { callToolAs } from "./helpers";

// The admin-only tool. Each call runs as a verified identity, the
// same thing /mcp hands the tools after checking the token and the member table
// (that part is covered in auth.test.ts and auth-flow.test.ts).

const ORG = "org-acme";
const admin: Identity = { userId: "user-admin", orgId: ORG, role: "admin" };
const member: Identity = { userId: "user-member", orgId: ORG, role: "member" };

describe("list_company_members is admin-only", () => {
  // The company and its two members, as Better Auth stores them in D1.
  beforeAll(async () => {
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(`insert into organization (id, name, slug, createdAt) values (?, ?, ?, ?)`).bind(ORG, "Acme", "acme", now),
      env.DB.prepare(`insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 0, ?, ?)`)
        .bind(admin.userId, "Ada Admin", "ada@acme.test", now, now),
      env.DB.prepare(`insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 0, ?, ?)`)
        .bind(member.userId, "Max Member", "max@acme.test", now, now),
      env.DB.prepare(`insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)`)
        .bind("m-admin", ORG, admin.userId, "admin", now),
      env.DB.prepare(`insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)`)
        .bind("m-member", ORG, member.userId, "member", now),
    ]);
  });

  it("refuses a member with a clear 403 error and no member data", async () => {
    const reply = await callToolAs(member, "list_company_members", {});
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content[0].text).toMatch(/^403 Forbidden/);
    expect(reply.result?.structuredContent).toBeUndefined();
    expect(reply.result?.content[0].text).not.toContain("ada@acme.test");
  });

  it("lists the company's members for an admin", async () => {
    const reply = await callToolAs(admin, "list_company_members", {});
    expect(reply.result?.isError).toBeUndefined();
    const members = reply.result?.structuredContent.members as { email: string; role: string }[];
    expect(members.map((m) => [m.email, m.role]).sort()).toEqual([
      ["ada@acme.test", "admin"],
      ["max@acme.test", "member"],
    ]);
  });
});

