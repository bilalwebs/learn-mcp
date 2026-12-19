import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../../src/claims";
import { testDb } from "../db/support";
import { cleanNeon, DECOY, everything, seedD1, seedNeon, tenancyCompanies } from "./fixtures";

// Tokens and companies, through the real Worker (README build step 7): a person who belongs to
// a shared-tier and an enterprise company connects an AI app once for each, and every token
// must speak for exactly the company chosen, for its whole life. Then access is taken away.
//
// Served /mcp requests read the company's tier from Neon, so those checks need the test
// database. Refusals (401, and 403 for a removed member) happen before that read.

const c = tenancyCompanies("tokens");
const BASE = new URL(env.BETTER_AUTH_URL).origin;
const RESOURCE = `${env.BETTER_AUTH_URL}/mcp`;
const REDIRECT = "http://127.0.0.1:33418/callback";
const EMAIL = `tokens-${Date.now().toString(36)}@tenancy.test`;
const FOREIGN_ORG = `org-tn-tokens-foreign`;

// ---------------------------------------------------------------- a browser

const jar = new Map<string, string>();
type Init = { method?: string; json?: unknown; form?: Record<string, string>; headers?: Record<string, string>; noCookies?: boolean };

async function send(path: string, init: Init = {}): Promise<Response> {
  const headers: Record<string, string> = { host: new URL(BASE).host, origin: BASE, accept: "application/json", ...init.headers };
  if (!init.noCookies && jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  let body: string | undefined;
  if (init.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.json);
  }
  if (init.form !== undefined) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(init.form).toString();
  }
  const res = await exports.default!.fetch(new Request(new URL(path, BASE), { method: init.method ?? "GET", headers, body, redirect: "manual" }));
  if (!init.noCookies) {
    for (const cookie of res.headers.getSetCookie()) {
      const [pair = ""] = cookie.split(";");
      const i = pair.indexOf("=");
      if (/max-age=0/i.test(cookie) || pair.slice(i + 1) === "") jar.delete(pair.slice(0, i));
      else jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
  }
  return res;
}

function signedQuery(url: string): string {
  const params = new URL(url, BASE).searchParams;
  const signed = new Set(params.getAll("ba_param"));
  const out = new URLSearchParams();
  for (const [k, v] of params) if (k === "sig" || k === "ba_param" || signed.has(k)) out.append(k, v);
  return out.toString();
}

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const claimsOf = (jwt: string) => JSON.parse(atob((jwt.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;

// Connect the AI app for one company: authorize -> (company page) -> consent -> code -> token.
async function connectFor(clientId: string, orgId: string): Promise<{ token: string; pages: string[] }> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, scope: "openid offline_access",
    state: "s1", code_challenge: challenge, code_challenge_method: "S256", resource: RESOURCE,
  });
  let next = (await send(`/api/auth/oauth2/authorize?${query}`, { headers: { accept: "text/html" } })).headers.get("location") ?? undefined;
  const pages: string[] = [];
  for (let i = 0; i < 6 && next && !next.startsWith(REDIRECT); i++) {
    const path = new URL(next, BASE).pathname;
    const oauth_query = signedQuery(next);
    pages.push(path);
    if (path === "/select-company") {
      expect((await send("/api/auth/organization/set-active", { method: "POST", json: { organizationId: orgId, oauth_query } })).status).toBe(200);
      next = ((await (await send("/api/auth/oauth2/continue", { method: "POST", json: { postLogin: true, oauth_query } })).json()) as { url?: string }).url;
    } else if (path === "/consent") {
      next = ((await (await send("/api/auth/oauth2/consent", { method: "POST", json: { accept: true, oauth_query } })).json()) as { url?: string }).url;
    } else {
      throw new Error(`unexpected page ${path}`);
    }
  }
  const code = next ? new URL(next).searchParams.get("code") : null;
  expect(code, `flow stopped after ${pages.join(" -> ")}`).toBeTruthy();
  const tokenRes = await send("/api/auth/oauth2/token", {
    method: "POST",
    form: { grant_type: "authorization_code", code: code!, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: RESOURCE },
    noCookies: true,
  });
  expect(tokenRes.status).toBe(200);
  return { token: ((await tokenRes.json()) as { access_token: string }).access_token, pages };
}

function mcp(token: string | undefined, tool: string, args: Record<string, unknown> = {}): Promise<Response> {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": tool,
  };
  if (token) headers.authorization = `Bearer ${token}`;
  return send("/mcp", {
    method: "POST",
    headers,
    noCookies: true,
    json: {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: {
        name: tool, arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
        },
      },
    },
  });
}

async function toolResult(token: string, tool: string, args: Record<string, unknown> = {}) {
  const res = await mcp(token, tool, args);
  expect(res.status, `${tool}: ${res.status}`).toBe(200);
  return ((await res.json()) as { result: { structuredContent?: any; isError?: boolean; content: { text: string }[] } }).result;
}

// ---------------------------------------------------------------- the person and their tokens

describe("tokens: one company per token", () => {
  let userId = "";
  let personalOrg = "";
  let clientId = "";
  let sharedToken = "";
  let enterpriseToken = "";
  let firstPages: string[] = [];

  beforeAll(async () => {
    await seedNeon(c);
    await seedD1(c);
    await env.DB.prepare("insert or ignore into organization (id, name, slug, createdAt) values (?, ?, ?, ?)").bind(FOREIGN_ORG, "Foreign Co", FOREIGN_ORG, new Date().toISOString()).run();

    // Sign up (which signs in): the person gets a Personal company, as every sign-up does.
    expect((await send("/api/auth/sign-up/email", { method: "POST", json: { name: "Tokens", email: EMAIL, password: "correct-horse-battery" } })).status).toBe(200);
    userId = (await env.DB.prepare(`select id from "user" where email = ?`).bind(EMAIL).first<{ id: string }>())!.id;
    personalOrg = (await env.DB.prepare("select organizationId from member where userId = ?").bind(userId).first<{ organizationId: string }>())!.organizationId;
    // ...and is also a member of the shared-tier company and of the enterprise company.
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)").bind(`m-tok-s-${userId}`, c.shared.orgId, userId, now),
      env.DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)").bind(`m-tok-e-${userId}`, c.enterprise.orgId, userId, now),
    ]);

    const res = await send("/api/auth/oauth2/register", {
      method: "POST",
      json: { client_name: "Tenancy app", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
    });
    expect(res.status).toBe(201);
    clientId = ((await res.json()) as { client_id: string }).client_id;

    const shared = await connectFor(clientId, c.shared.orgId);
    sharedToken = shared.token;
    firstPages = shared.pages;
    enterpriseToken = (await connectFor(clientId, c.enterprise.orgId)).token;
  }, 120_000);

  afterAll(async () => {
    await cleanNeon(c);
  });

  // ---------------------------------------------------------------- 3. company switching

  it("asks a person in several companies which company the connection is for", () => {
    expect(firstPages[0]).toBe("/select-company");
  });

  it("issues each token for exactly the company chosen, for this server, for this person", () => {
    for (const [token, orgId] of [
      [sharedToken, c.shared.orgId],
      [enterpriseToken, c.enterprise.orgId],
    ] as const) {
      const claims = claimsOf(token);
      expect(claims[ORG_CLAIM]).toBe(orgId);
      expect(claims.sub).toBe(userId);
      expect([claims.aud].flat()).toContain(RESOURCE);
      // One company, as a single string: never a list, never the Personal company.
      expect(typeof claims[ORG_CLAIM]).toBe("string");
      expect(claims[ORG_CLAIM]).not.toBe(personalOrg);
    }
  });

  it.skipIf(!testDb)("gives each token its own company's tenant context and data", async () => {
    const [shared, enterprise, sharedList, enterpriseList] = await Promise.all([
      toolResult(sharedToken, "list_orders"),
      toolResult(enterpriseToken, "list_orders"),
      toolResult(sharedToken, "list_my_companies"),
      toolResult(enterpriseToken, "list_my_companies"),
    ]);
    expect(everything(shared)).toContain(c.shared.customer);
    expect(everything(shared)).not.toContain(c.enterprise.customer);
    expect(everything(enterprise)).toContain(c.enterprise.customer);
    expect(everything(enterprise)).not.toContain(c.shared.customer);
    for (const r of [shared, enterprise]) expect(everything(r)).not.toContain(DECOY);

    const sharedCompanies = sharedList.structuredContent.companies as { name: string; current: boolean }[];
    const enterpriseCompanies = enterpriseList.structuredContent.companies as { name: string; current: boolean }[];
    expect(sharedCompanies.filter((x) => x.current).map((x) => x.name)).toEqual([`Shared Co ${c.tag}`]);
    expect(enterpriseCompanies.filter((x) => x.current).map((x) => x.name)).toEqual([`Enterprise Co ${c.tag}`]);
  }, 60_000);

  it.skipIf(!testDb)("keeps an old token on its original company after the person switched", async () => {
    // The enterprise token was issued after the shared one: the shared token still speaks for
    // the shared company, and nothing the person does in the browser changes that.
    await send("/api/auth/organization/set-active", { method: "POST", json: { organizationId: c.enterprise.orgId } });
    const shared = await toolResult(sharedToken, "list_orders");
    expect(everything(shared)).toContain(c.shared.customer);
    expect(everything(shared)).not.toContain(c.enterprise.customer);
    expect(claimsOf(sharedToken)[ORG_CLAIM]).toBe(c.shared.orgId);
  }, 60_000);

  it.skipIf(!testDb)("ignores a company named in a tool call's arguments", async () => {
    const reply = await toolResult(sharedToken, "list_orders", { orgId: c.enterprise.orgId, organizationId: c.enterprise.orgId });
    expect(everything(reply)).not.toContain(c.enterprise.customer);
  }, 60_000);

  // ---------------------------------------------------------------- 6. authorization

  it("refuses a request with no token", async () => {
    expect((await mcp(undefined, "list_orders")).status).toBe(401);
  });

  it("refuses a token whose company was changed to another company", async () => {
    const [header, , signature] = sharedToken.split(".");
    const payload = b64url(new TextEncoder().encode(JSON.stringify({ ...claimsOf(sharedToken), [ORG_CLAIM]: c.enterprise.orgId })));
    expect((await mcp(`${header}.${payload}.${signature}`, "list_orders")).status).toBe(401);
  });

  it("does not let a person choose a company they don't belong to", async () => {
    const res = await send("/api/auth/organization/set-active", { method: "POST", json: { organizationId: FOREIGN_ORG } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const sessions = (await env.DB.prepare("select activeOrganizationId from session where userId = ?").bind(userId).all<{ activeOrganizationId: string | null }>()).results;
    for (const s of sessions) expect(s.activeOrganizationId).not.toBe(FOREIGN_ORG);
  });

  it("refuses a removed member on the very next call, and leaves their other company's token working", async () => {
    await env.DB.prepare("delete from member where userId = ? and organizationId = ?").bind(userId, c.shared.orgId).run();
    // Now a non-member of the shared company: its token is refused.
    expect((await mcp(sharedToken, "list_orders")).status).toBe(403);
    expect((await mcp(sharedToken, "list_my_companies")).status).toBe(403);
    // The enterprise membership is untouched, so that token still works.
    if (testDb) expect((await mcp(enterpriseToken, "list_orders")).status).toBe(200);
  }, 60_000);

  it("refuses the other token too once that membership is removed", async () => {
    await env.DB.prepare("delete from member where userId = ? and organizationId = ?").bind(userId, c.enterprise.orgId).run();
    expect((await mcp(enterpriseToken, "list_orders")).status).toBe(403);
  });
});
