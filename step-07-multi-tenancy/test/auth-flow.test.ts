import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../src/claims";
import { pointAtTestDatabase, testDb } from "./db/support";

// The whole sign-in flow, through the real Worker and its D1 database: an AI app
// registers (DCR), a new user signs up, gets a personal company, approves the app,
// and the token it receives opens /mcp. Then the company and the role are changed
// in D1 to show /mcp re-checks them on every request.
//
// These are the same requests the pages in src/pages.ts send from a browser.

const BASE = new URL(env.BETTER_AUTH_URL).origin;
const RESOURCE = `${env.BETTER_AUTH_URL}/mcp`;
const REDIRECT = "http://127.0.0.1:33418/callback";

const jar = new Map<string, string>();
function storeCookies(res: Response) {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const i = pair.indexOf("=");
    const name = pair.slice(0, i);
    const value = pair.slice(i + 1);
    if (/max-age=0/i.test(c) || value === "") jar.delete(name);
    else jar.set(name, value);
  }
}

type Options = { method?: string; json?: unknown; form?: Record<string, string>; headers?: Record<string, string> };
async function send(path: string, { method = "GET", json, form, headers = {} }: Options = {}): Promise<Response> {
  // Real clients always send Host; a Request built in a test doesn't, and the MCP
  // handler refuses a localhost request without it (DNS-rebinding protection).
  const h: Record<string, string> = { host: new URL(BASE).host, origin: BASE, accept: "application/json", ...headers };
  if (jar.size) h.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  let body: string | undefined;
  if (json !== undefined) {
    h["content-type"] = "application/json";
    body = JSON.stringify(json);
  }
  if (form !== undefined) {
    h["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(form).toString();
  }
  const res = await exports.default.fetch(new Request(new URL(path, BASE), { method, headers: h, body, redirect: "manual" }));
  storeCookies(res);
  return res;
}

// The signed parameters of a page URL, as src/pages.ts sends them back.
function signedQuery(url: string): string {
  const params = new URL(url, BASE).searchParams;
  const signed = new Set(params.getAll("ba_param"));
  const out = new URLSearchParams();
  for (const [k, v] of params) if (k === "sig" || k === "ba_param" || signed.has(k)) out.append(k, v);
  return out.toString();
}

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const claimsOf = (jwt: string) =>
  JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;

type Page = (path: string, oauthQuery: string) => Promise<{ url?: string }>;

// authorize -> pages -> redirect with a code -> token endpoint.
async function connect(clientId: string, onPage: Page) {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, scope: "openid offline_access",
    state: "s1", code_challenge: challenge, code_challenge_method: "S256", resource: RESOURCE,
  });
  const res = await send(`/api/auth/oauth2/authorize?${query}`, { headers: { accept: "text/html" } });
  let next = res.headers.get("location") ?? undefined;
  const pages: string[] = [];
  for (let i = 0; i < 5 && next && !next.startsWith(REDIRECT); i++) {
    const path = new URL(next, BASE).pathname;
    pages.push(path);
    next = (await onPage(path, signedQuery(next))).url;
  }
  const code = next ? new URL(next).searchParams.get("code") : null;
  expect(code, `flow stopped after ${pages.join(" -> ")}`).toBeTruthy();
  const tokenRes = await send("/api/auth/oauth2/token", {
    method: "POST",
    form: { grant_type: "authorization_code", code: code!, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: RESOURCE },
  });
  expect(tokenRes.status).toBe(200);
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  return { pages, token: access_token };
}

const approve: Page = async (path, oauth_query) => {
  expect(path).toBe("/consent");
  return (await send("/api/auth/oauth2/consent", { method: "POST", json: { accept: true, oauth_query } })).json();
};

function mcp(token: string | undefined, method: string, params: Record<string, unknown> = {}, name?: string) {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": method,
  };
  if (name) headers["mcp-name"] = name;
  if (token) headers.authorization = `Bearer ${token}`;
  return send("/mcp", {
    method: "POST",
    headers,
    json: {
      jsonrpc: "2.0", id: 1, method,
      params: { ...params, _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
      } },
    },
  });
}

describe("sign-in flow, end to end", () => {
  let clientId = "";
  let userId = "";
  let personalOrg = "";
  let token = "";

  let firstPages: string[] = [];

  // Storage written here is kept for every test in this block; each test's own
  // writes are rolled back after it. So the sign-up happens once, here.
  beforeAll(async () => {
    // The tier lookup on each served /mcp request goes to the run's throwaway database.
    if (testDb) pointAtTestDatabase();
    const res = await send("/api/auth/oauth2/register", {
      method: "POST",
      json: { client_name: "Test app", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
    });
    expect(res.status).toBe(201);
    clientId = ((await res.json()) as { client_id: string }).client_id;

    const flow = await connect(clientId, async (path, oauth_query) => {
      if (path === "/sign-in") {
        return (await send("/api/auth/sign-up/email", {
          method: "POST", json: { name: "Test User", email: "flow@example.com", password: "correct-horse-battery", oauth_query },
        })).json();
      }
      return approve(path, oauth_query);
    });
    firstPages = flow.pages;
    token = flow.token;
    const user = await env.DB.prepare(`select id from "user" where email = ?`).bind("flow@example.com").first<{ id: string }>();
    userId = user!.id;
  });

  it("signs up, creates a personal company with the user as admin, and issues a token for it", async () => {
    // One company: no company page, straight to consent.
    expect(firstPages).toEqual(["/sign-in", "/consent"]);

    const members = await env.DB.prepare(`select organizationId, role from member where userId = ?`).bind(userId).all<{ organizationId: string; role: string }>();
    expect(members.results).toHaveLength(1);
    expect(members.results[0].role).toBe("admin");
    personalOrg = members.results[0].organizationId;

    const claims = claimsOf(token);
    expect(claims.sub).toBe(userId);
    expect(claims[ORG_CLAIM]).toBe(personalOrg);
    expect([claims.aud].flat()).toContain(RESOURCE);
  });

  // Every served /mcp request reads the company's tier from Neon (the tenant context, built once
  // per request), so the checks that expect a request to be served need the test database.
  // Refusals (401, and 403 for a removed member or an unknown role) happen before that read.
  it.skipIf(!testDb)("lets the signed-in user reach the tools with that token", async () => {
    // list_company_members reads only D1 itself; the request still reads the tier once from Neon.
    const res = await mcp(token, "tools/call", { name: "list_company_members", arguments: {} }, "list_company_members");
    expect(res.status).toBe(200);
    const reply = (await res.json()) as { result: { structuredContent: { count: number } } };
    expect(reply.result.structuredContent.count).toBe(1);
  });

  it("refuses a token whose company claim was edited", async () => {
    const [header, , signature] = token.split(".");
    const payload = b64url(new TextEncoder().encode(JSON.stringify({ ...claimsOf(token), [ORG_CLAIM]: "another-company" })));
    expect((await mcp(`${header}.${payload}.${signature}`, "tools/list")).status).toBe(401);
  });

  it("asks a user with two companies to choose, and puts the choice in the token", async () => {
    const created = await send("/api/auth/organization/create", { method: "POST", json: { name: "Second Co", slug: "second-co" } });
    const second = (await created.json()) as { id: string };
    const flow = await connect(clientId, async (path, oauth_query) => {
      if (path === "/select-company") {
        await send("/api/auth/organization/set-active", { method: "POST", json: { organizationId: second.id, oauth_query } });
        return (await send("/api/auth/oauth2/continue", { method: "POST", json: { postLogin: true, oauth_query } })).json();
      }
      return approve(path, oauth_query);
    });
    expect(flow.pages).toEqual(["/select-company", "/consent"]);
    expect(claimsOf(flow.token)[ORG_CLAIM]).toBe(second.id);
  });

  it.skipIf(!testDb)("reads the role from the member table on every request", async () => {
    const setRole = (role: string) =>
      env.DB.prepare(`update member set role = ? where userId = ? and organizationId = ?`).bind(role, userId, personalOrg).run();
    await setRole("owner"); // not a role this server knows
    expect((await mcp(token, "tools/list")).status).toBe(403);
    await setRole("admin");
    expect((await mcp(token, "tools/list")).status).toBe(200);
  });

  // ---- Request-level tenant checks (build step 3): a real token, through the real Worker ----

  // Another company, with a member of its own, that the flow user does not belong to. Each
  // test's writes are rolled back after it, so every test that needs it adds it.
  const OTHER_ORG = "org-flow-other";
  const OTHER_EMAIL = "other-member@other.example";
  // D1 writes made inside a test in this file are NOT rolled back afterwards (a removal here
  // stayed removed for the next test), so every test below undoes its own changes.
  async function addOtherCompany() {
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare("insert or ignore into organization (id, name, slug, createdAt) values (?, ?, ?, ?)").bind(OTHER_ORG, "Other Co", "flow-other-co", now),
      env.DB.prepare(`insert or ignore into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 0, ?, ?)`).bind("user-flow-other", "Other Member", OTHER_EMAIL, now, now),
      env.DB.prepare("insert or ignore into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)").bind("m-flow-other", OTHER_ORG, "user-flow-other", "admin", now),
    ]);
  }
  async function removeOtherCompany() {
    await env.DB.batch([
      env.DB.prepare("delete from member where id = ?").bind("m-flow-other"),
      env.DB.prepare(`delete from "user" where id = ?`).bind("user-flow-other"),
      env.DB.prepare("delete from organization where id = ?").bind(OTHER_ORG),
    ]);
  }
  // Run `fn` with the flow user removed from their personal company, then put the same row back.
  async function withMembershipRemoved(fn: () => Promise<void>) {
    const row = await env.DB.prepare("select id, organizationId, userId, role, createdAt from member where userId = ? and organizationId = ?")
      .bind(userId, personalOrg)
      .first<{ id: string; organizationId: string; userId: string; role: string; createdAt: string }>();
    expect(row, "the flow user should be a member before this test").not.toBeNull();
    await env.DB.prepare("delete from member where id = ?").bind(row!.id).run();
    try {
      await fn();
    } finally {
      await env.DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)")
        .bind(row!.id, row!.organizationId, row!.userId, row!.role, row!.createdAt)
        .run();
    }
  }
  const setFlowRole = (role: string) =>
    env.DB.prepare(`update member set role = ? where userId = ? and organizationId = ?`).bind(role, userId, personalOrg).run();
  type MembersReply = { result?: { isError?: boolean; content: { text: string }[]; structuredContent?: { count: number; members: { email: string }[] } }; error?: { message: string } };

  it("refuses a removed member a tool call, not only tools/list", async () => {
    await withMembershipRemoved(async () => {
      const res = await mcp(token, "tools/call", { name: "list_company_members", arguments: {} }, "list_company_members");
      expect(res.status).toBe(403);
      const reply = (await res.json()) as MembersReply;
      expect(reply.result).toBeUndefined();
      expect(reply.error?.message).toMatch(/no longer a member/);
    });
  });

  it.skipIf(!testDb)("refuses a demoted admin the admin-only tool on the very next call, with the same token", async () => {
    // Still a member, so the request is served, but the role re-read from D1 is now member.
    await setFlowRole("member");
    try {
      const res = await mcp(token, "tools/call", { name: "list_company_members", arguments: {} }, "list_company_members");
      expect(res.status).toBe(200);
      const reply = (await res.json()) as MembersReply;
      expect(reply.result?.isError).toBe(true);
      expect(reply.result?.content[0]!.text).toMatch(/^403 Forbidden/);
      expect(reply.result?.structuredContent).toBeUndefined();
      expect(JSON.stringify(reply)).not.toContain("flow@example.com");
    } finally {
      await setFlowRole("admin");
    }
    // Promoted back: the same token reaches the tool again.
    const again = (await (await mcp(token, "tools/call", { name: "list_company_members", arguments: {} }, "list_company_members")).json()) as MembersReply;
    expect(again.result?.isError).toBeUndefined();
  });

  it.skipIf(!testDb)("ignores another company's IDs in the tool arguments", async () => {
    await addOtherCompany();
    try {
      const res = await mcp(
        token,
        "tools/call",
        { name: "list_company_members", arguments: { orgId: OTHER_ORG, organizationId: OTHER_ORG, org_id: OTHER_ORG, userId: "user-flow-other", role: "admin" } },
        "list_company_members",
      );
      const text = JSON.stringify(await res.json());
      // Whatever the server does with the extra arguments, it never answers for the other company.
      expect(text).not.toContain(OTHER_EMAIL);
      expect(text).not.toContain("Other Member");
    } finally {
      await removeOtherCompany();
    }
  });

  it.skipIf(!testDb)("lets the verified identity win over a company named anywhere else in the request", async () => {
    await addOtherCompany();
    try {
      await identityWinsOverRequest();
    } finally {
      await removeOtherCompany();
    }
  });

  async function identityWinsOverRequest() {
    // The other company in a header, in the request parameters and in _meta, all at once.
    const res = await send("/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "list_company_members",
        authorization: `Bearer ${token}`, "x-org-id": OTHER_ORG, "x-tenant-id": OTHER_ORG,
      },
      json: {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: {
          name: "list_company_members", arguments: {}, orgId: OTHER_ORG, tenant: { orgId: OTHER_ORG, role: "admin", tier: "enterprise" },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
            orgId: OTHER_ORG,
          },
        },
      },
    });
    expect(res.status).toBe(200);
    const reply = (await res.json()) as MembersReply;
    // The answer is for the token's company: the flow user's personal company, with one member.
    expect(reply.result?.isError).toBeUndefined();
    expect(reply.result?.structuredContent?.count).toBe(1);
    expect(reply.result?.structuredContent?.members.map((m) => m.email)).toEqual(["flow@example.com"]);
    expect(JSON.stringify(reply)).not.toContain(OTHER_EMAIL);
  }

  it("refuses the same token once the user is removed from the company", async () => {
    await env.DB.prepare(`delete from member where userId = ? and organizationId = ?`).bind(userId, personalOrg).run();
    const res = await mcp(token, "tools/list");
    expect(res.status).toBe(403);
    const reply = (await res.json()) as { error: { message: string } };
    expect(reply.error.message).toMatch(/no longer a member/);
  });
});
