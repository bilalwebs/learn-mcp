import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

// /accept-invitation through the real Worker: a real Better Auth session (from signing up), a
// real invitation row in D1, and the page's GET and POST. It needs no Neon.

const BASE = new URL(env.BETTER_AUTH_URL).origin;
const INVITER_ORG = "org-ai-inviter";
const INVITER = "user-ai-inviter";
const EMAIL = "invitee@accept.test";
const DAY = 24 * 60 * 60 * 1000;

let cookie = "";
let inviteeId = "";
let counter = 0;

// A request to the Worker, as a browser on this server's own origin would send it.
function send(path: string, init: { method?: string; body?: BodyInit; headers?: Record<string, string>; withCookie?: boolean } = {}) {
  const headers: Record<string, string> = { host: new URL(BASE).host, origin: BASE, ...init.headers };
  if (init.withCookie !== false && cookie) headers.cookie = cookie;
  return exports.default!.fetch(new Request(new URL(path, BASE), { method: init.method ?? "GET", headers, body: init.body, redirect: "manual" }));
}

// An invitation row for INVITER_ORG, written the way createInvitation() writes one.
async function invite({ email = EMAIL, role = "member", status = "pending", expiresInMs = DAY } = {}): Promise<string> {
  const id = `inv-ai-${++counter}`;
  await env.DB.prepare(
    "insert into invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId) values (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, INVITER_ORG, email, role, status, new Date(Date.now() + expiresInMs).toISOString(), new Date().toISOString(), INVITER)
    .run();
  return id;
}

function accept(id: string, init: { headers?: Record<string, string>; withCookie?: boolean } = {}) {
  return send("/accept-invitation", {
    method: "POST",
    body: new URLSearchParams({ id }).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded", ...init.headers },
    withCookie: init.withCookie,
  });
}

async function membership(orgId = INVITER_ORG) {
  return env.DB.prepare("select role from member where userId = ? and organizationId = ?").bind(inviteeId, orgId).first<{ role: string }>();
}

beforeAll(async () => {
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("insert into organization (id, name, slug, createdAt) values (?, ?, ?, ?)").bind(INVITER_ORG, "Inviting Co", "ai-inviting-co", now),
    env.DB.prepare(`insert into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 0, ?, ?)`).bind(INVITER, "Inviter", "inviter@accept.test", now, now),
    env.DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)").bind("ai-m-inviter", INVITER_ORG, INVITER, "admin", now),
  ]);
  // Sign up as the invited person, which signs them in: the response sets the session cookie.
  const res = await send("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ name: "Invitee", email: EMAIL, password: "correct-horse-battery" }),
    withCookie: false,
  });
  expect(res.status).toBe(200);
  cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  expect(cookie).toContain("session_token");
  inviteeId = (await env.DB.prepare(`select id from "user" where email = ?`).bind(EMAIL).first<{ id: string }>())!.id;
});

describe("GET /accept-invitation", () => {
  it("shows the invitation and an Accept button to the signed-in user, and accepts nothing", async () => {
    const id = await invite();
    const res = await send(`/accept-invitation?id=${id}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Accept invitation");
    expect(html).toContain(EMAIL);
    expect(html).toContain(`value="${id}"`);
    expect(await membership()).toBeNull();
    // Served with the same protective headers as the other pages.
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("asks someone who is not signed in to sign in first", async () => {
    const res = await send(`/accept-invitation?id=${await invite()}`, { withCookie: false });
    expect(res.status).toBe(401);
    expect(await res.text()).toMatch(/Sign in to accept this invitation/);
  });
});

describe("POST /accept-invitation", () => {
  it("accepts an invitation for the signed-in user's email and adds them with the invited role", async () => {
    const id = await invite({ role: "admin" });
    const res = await accept(id);
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/Invitation accepted[\s\S]*admin/);
    expect(await membership()).toEqual({ role: "admin" });
    const row = await env.DB.prepare("select status from invitation where id = ?").bind(id).first<{ status: string }>();
    expect(row!.status).toBe("accepted");
    await env.DB.prepare("delete from member where userId = ? and organizationId = ?").bind(inviteeId, INVITER_ORG).run();
  });

  it("shows an invitation for another email exactly like one that does not exist", async () => {
    const other = await invite({ email: "someone-else@accept.test" });
    const forOther = await accept(other);
    const missing = await accept("inv-ai-does-not-exist");
    expect(forOther.status).toBe(404);
    expect(missing.status).toBe(404);
    // Each page gets a fresh CSP nonce, so compare the pages with the nonce taken out.
    const withoutNonce = (html: string) => html.replace(/nonce="[^"]*"/g, 'nonce=""');
    expect(withoutNonce(await forOther.text())).toBe(withoutNonce(await missing.text()));
    expect(await membership()).toBeNull();
  });

  it("shows the same not-found page for a malformed id", async () => {
    const res = await accept("<script>alert(1)</script>");
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toMatch(/Invitation not found/);
    expect(html).not.toContain("<script>alert(1)</script>");
  });

  it("refuses an expired invitation", async () => {
    const res = await accept(await invite({ expiresInMs: -60_000 }));
    expect(res.status).toBe(410);
    expect(await res.text()).toMatch(/expired/);
    expect(await membership()).toBeNull();
  });

  it("refuses an invitation that was already used", async () => {
    const res = await accept(await invite({ status: "accepted" }));
    expect(res.status).toBe(409);
    expect(await res.text()).toMatch(/already been used/);
  });

  it("can be used only once", async () => {
    const id = await invite();
    expect((await accept(id)).status).toBe(200);
    const again = await accept(id);
    expect(again.status).toBe(409);
    await env.DB.prepare("delete from member where userId = ? and organizationId = ?").bind(inviteeId, INVITER_ORG).run();
  });

  it("tells someone who is already a member that there is nothing to accept", async () => {
    await env.DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)")
      .bind("ai-m-existing", INVITER_ORG, inviteeId, "member", new Date().toISOString())
      .run();
    try {
      const res = await accept(await invite());
      expect(res.status).toBe(409);
      expect(await res.text()).toMatch(/already a member/);
    } finally {
      await env.DB.prepare("delete from member where id = ?").bind("ai-m-existing").run();
    }
  });

  it("asks someone who is not signed in to sign in first, and accepts nothing", async () => {
    const res = await accept(await invite(), { withCookie: false });
    expect(res.status).toBe(401);
    expect(await membership()).toBeNull();
  });

  it("refuses a POST sent from another site", async () => {
    const res = await accept(await invite(), { headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(403);
    expect(await membership()).toBeNull();
  });
});

describe("other methods", () => {
  it("serves only GET and POST", async () => {
    const res = await send("/accept-invitation", { method: "PUT" });
    expect(res.status).toBe(404);
  });
});
