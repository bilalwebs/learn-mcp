import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../src/claims";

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

  it("lets the signed-in user reach the tools with that token", async () => {
    // list_company_members reads only D1, so this proves the token reaches a tool without needing Neon.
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

  it("reads the role from the member table on every request", async () => {
    const setRole = (role: string) =>
      env.DB.prepare(`update member set role = ? where userId = ? and organizationId = ?`).bind(role, userId, personalOrg).run();
    await setRole("owner"); // not a role this server knows
    expect((await mcp(token, "tools/list")).status).toBe(403);
    await setRole("admin");
    expect((await mcp(token, "tools/list")).status).toBe(200);
  });

  it("refuses the same token once the user is removed from the company", async () => {
    await env.DB.prepare(`delete from member where userId = ? and organizationId = ?`).bind(userId, personalOrg).run();
    const res = await mcp(token, "tools/list");
    expect(res.status).toBe(403);
    const reply = (await res.json()) as { error: { message: string } };
    expect(reply.error.message).toMatch(/no longer a member/);
  });
});
