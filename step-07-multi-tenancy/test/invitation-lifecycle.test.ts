import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { pointAtTestDatabase, testDb } from "./db/support";
import { Browser } from "./tenancy/http";
import { connectForCompany, mcpToolResult, registerOAuthClient, signUp, type SignedUpPerson } from "./tenancy/sessions";

// The whole invitation lifecycle (README build step 5), through the real Worker, as the three
// people of the manual check would do it:
//   A, an admin, invites C by email through the invite_member tool;
//   B, signed in as someone else, tries to use C's invitation and must fail;
//   C opens the link and accepts it, and becomes a member of A's company.
//
// The accept form is a plain HTML form POST. On a page served with this server's headers, a
// browser sends it with `Origin` set to this server, or `null` under some referrer policies,
// plus `Sec-Fetch-Site: same-origin`. The requests below send exactly what a browser sends;
// the earlier bug was a check that refused the browser's `Origin: null`.
//
// invite_member and list_company_members run through /mcp, whose served requests read the
// company's tier from Neon, so those parts need the test database.

// What a browser sends with the form POST from this server's own page (Origin "null" is what
// a "no-referrer" page produces; Sec-Fetch-Site is what every current browser adds).
const BROWSER_FORM_POST = { origin: "null", "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const TIMEOUT = 120_000;

async function invitationRow(id: string) {
  return env.DB.prepare("select organizationId, email, role, status from invitation where id = ?").bind(id).first<{ organizationId: string; email: string; role: string; status: string }>();
}

async function membershipOf(userId: string, orgId: string) {
  return env.DB.prepare("select role from member where userId = ? and organizationId = ?").bind(userId, orgId).first<{ role: string }>();
}

function accept(person: SignedUpPerson, invitationId: string, headers: Record<string, string> = BROWSER_FORM_POST) {
  return person.browser.send("/accept-invitation", { method: "POST", form: { id: invitationId }, headers: { accept: "text/html", ...headers } });
}

describe.skipIf(!testDb)("the invitation lifecycle", () => {
  let A: SignedUpPerson;
  let B: SignedUpPerson;
  let C: SignedUpPerson;
  let tokenA = "";
  let invitationId = "";

  type Members = { members: { email: string; role: string }[]; count: number };
  const membersOfA = async () => (await mcpToolResult(tokenA, "list_company_members")).structuredContent as Members;

  beforeAll(async () => {
    pointAtTestDatabase();
    A = await signUp("usera");
    B = await signUp("userb");
    C = await signUp("userc");
    // A connects an AI app for A's own company, where A is the admin.
    const clientId = await registerOAuthClient("Invitation lifecycle app");
    tokenA = (await connectForCompany(A.browser, clientId, A.personalOrgId)).token;
  }, TIMEOUT);

  // ---------------------------------------------------------------- A invites C

  describe("user A, the admin", () => {
    it("lists only themself as a member before inviting", async () => {
      const before = await membersOfA();
      expect(before.members.map((m) => [m.email, m.role])).toEqual([[A.email, "admin"]]);
    }, TIMEOUT);

    it("invites user C through invite_member, and the invitation is pending", async () => {
      const result = await mcpToolResult(tokenA, "invite_member", { email: C.email });
      expect(result.isError, result.content[0]?.text).toBeUndefined();
      expect(result.content[0]!.text).toContain(C.email);
      const row = await env.DB.prepare("select id from invitation where email = ? and organizationId = ?").bind(C.email, A.personalOrgId).first<{ id: string }>();
      expect(row).toBeTruthy();
      invitationId = row!.id;
      expect(await invitationRow(invitationId)).toEqual({ organizationId: A.personalOrgId, email: C.email, role: "member", status: "pending" });
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- B tries C's invitation

  describe("user B, who was not invited", () => {
    it("learns nothing from opening the link: the page is the same as for an invitation that doesn't exist", async () => {
      // Opening the link never looks the invitation up (only accepting does), so it shows B the
      // generic Accept form, naming only B's own email, exactly as for a made-up id.
      const withoutNonce = (html: string) => html.replace(/nonce="[^"]*"/g, 'nonce=""');
      const opened = await B.browser.send(`/accept-invitation?id=${invitationId}`, { headers: { accept: "text/html" } });
      const madeUp = await B.browser.send("/accept-invitation?id=inv-does-not-exist", { headers: { accept: "text/html" } });
      expect(opened.status).toBe(200);
      const html = await opened.text();
      expect(withoutNonce(html).replace(invitationId, "ID")).toBe(withoutNonce(await madeUp.text()).replace("inv-does-not-exist", "ID"));
      expect(html).toContain(B.email);
      expect(html).not.toContain(C.email);
      expect(html).not.toContain(A.email);
    });

    it("can't accept C's invitation, even with a browser's same-origin POST", async () => {
      const res = await accept(B, invitationId);
      expect(res.status).toBe(404);
      expect(await res.text()).toMatch(/Invitation not found/);
    });

    it("does not become a member of A's company, and the invitation stays pending", async () => {
      expect(await membershipOf(B.userId, A.personalOrgId)).toBeNull();
      expect((await invitationRow(invitationId))?.status).toBe("pending");
    });
  });

  // ---------------------------------------------------------------- C accepts

  describe("user C, the invited person", () => {
    it("opens the invitation link and sees the Accept button", async () => {
      const opened = await C.browser.send(`/accept-invitation?id=${invitationId}`, { headers: { accept: "text/html" } });
      expect(opened.status).toBe(200);
      const html = await opened.text();
      expect(html).toContain(`You are signed in as <strong>${C.email}</strong>`);
      expect(html).toContain("Accept invitation");
      // Served with the referrer policy that lets the browser send this server's Origin on the form POST.
      expect(opened.headers.get("referrer-policy")).toBe("same-origin");
      // Opening the link joins nothing.
      expect(await membershipOf(C.userId, A.personalOrgId)).toBeNull();
    });

    it("accepts it with exactly the POST a browser sends from that page", async () => {
      const res = await accept(C, invitationId);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.text()).toMatch(/Invitation accepted[\s\S]*member/);
      expect(await membershipOf(C.userId, A.personalOrgId)).toEqual({ role: "member" });
      expect((await invitationRow(invitationId))?.status).toBe("accepted");
    });

    it("can't accept it a second time", async () => {
      const again = await accept(C, invitationId);
      expect(again.status).toBe(409);
      expect(await again.text()).toMatch(/already been used/);
    });
  });

  // ---------------------------------------------------------------- A checks the members

  describe("user A, after the invitation was accepted", () => {
    it("lists A as admin and C as member, and not B", async () => {
      const after = await membersOfA();
      const roles = Object.fromEntries(after.members.map((m) => [m.email, m.role]));
      expect(roles).toEqual({ [A.email]: "admin", [C.email]: "member" });
      expect(roles[B.email]).toBeUndefined();
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- edge cases

  describe("edge cases", () => {
    // An invitation row for A's company, written the way createInvitation() writes one.
    async function invitationFor(email: string, { status = "pending", expiresInMs = 86_400_000 } = {}) {
      const id = `inv-lifecycle-${crypto.randomUUID().slice(0, 12)}`;
      await env.DB.prepare(
        "insert into invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId) values (?, ?, ?, 'member', ?, ?, ?, ?)",
      )
        .bind(id, A.personalOrgId, email, status, new Date(Date.now() + expiresInMs).toISOString(), new Date().toISOString(), A.userId)
        .run();
      return id;
    }

    it("rejects an expired invitation, and adds nobody", async () => {
      const late = await signUp("userlate");
      const id = await invitationFor(late.email, { expiresInMs: -60_000 });
      const res = await accept(late, id);
      expect(res.status).toBe(410);
      expect(await res.text()).toMatch(/expired/);
      expect(await membershipOf(late.userId, A.personalOrgId)).toBeNull();
    });

    it("rejects an invitation that was already accepted, so it can't be reused by anyone", async () => {
      const D = await signUp("userd");
      const id = await invitationFor(D.email, { status: "accepted" });
      expect((await accept(D, id)).status).toBe(409);
      expect(await membershipOf(D.userId, A.personalOrgId)).toBeNull();
      // The used invitation from the main flow can't be reused by C or by B either.
      expect((await accept(C, invitationId)).status).toBe(409);
      expect((await accept(B, invitationId)).status).toBe(404);
    });

    it("rejects duplicate acceptance sent twice at once: exactly one wins", async () => {
      const E = await signUp("usere");
      const id = await invitationFor(E.email);
      const results = await Promise.all([accept(E, id), accept(E, id)]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      expect(await membershipOf(E.userId, A.personalOrgId)).toEqual({ role: "member" });
      const rows = await env.DB.prepare("select count(*) as n from member where userId = ? and organizationId = ?").bind(E.userId, A.personalOrgId).first<{ n: number }>();
      expect(rows!.n).toBe(1);
    });

    it("refuses to accept for someone who is not signed in", async () => {
      const F = await signUp("userf");
      const id = await invitationFor(F.email);
      const res = await new Browser().send("/accept-invitation", { method: "POST", form: { id }, headers: { accept: "text/html", ...BROWSER_FORM_POST } });
      expect(res.status).toBe(401);
      expect(await membershipOf(F.userId, A.personalOrgId)).toBeNull();
      expect((await invitationRow(id))?.status).toBe("pending");
    });

    it("still refuses a POST from another site, whatever its Origin says", async () => {
      const G = await signUp("userg");
      const id = await invitationFor(G.email);
      const forged: Record<string, string>[] = [
        { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
        { origin: "https://evil.example", "sec-fetch-site": "same-origin" },
        { origin: "null", "sec-fetch-site": "cross-site" },
        { origin: "null", "sec-fetch-site": "same-site" },
        { origin: "null", "sec-fetch-site": "none" },
        { origin: "null" },
      ];
      for (const headers of forged) {
        const res = await accept(G, id, headers);
        expect(res.status, JSON.stringify(headers)).toBe(403);
      }
      expect(await membershipOf(G.userId, A.personalOrgId)).toBeNull();
      expect((await invitationRow(id))?.status).toBe("pending");
    });

    it("rejects a malformed invitation id", async () => {
      const res = await accept(C, "<script>alert(1)</script>");
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("<script>alert(1)</script>");
    });
  });
});
