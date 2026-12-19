import { env } from "cloudflare:workers";
import { expect } from "vitest";
import type { Role } from "../../src/identity";
import { b64url, BASE, Browser, REDIRECT, RESOURCE, signedQuery } from "./http";

// Sessions, OAuth connections and tokens for the cross-tenant suite, through the real Worker:
// a person signs up, belongs to companies, connects an AI app for one company at a time, and
// calls /mcp with the token they got. These are the same requests src/pages.ts and an MCP
// client send.

export interface SignedUpPerson {
  browser: Browser;
  userId: string;
  email: string;
  // The Personal company every email sign-up gets, with the person as its admin.
  personalOrgId: string;
}

// Sign up (which also signs in, so the browser keeps a session cookie).
export async function signUp(label: string, browser = new Browser()): Promise<SignedUpPerson> {
  const email = `${label}-${crypto.randomUUID().slice(0, 8)}@tenancy.test`;
  const res = await browser.send("/api/auth/sign-up/email", { method: "POST", json: { name: label, email, password: "correct-horse-battery" } });
  expect(res.status, `sign-up of ${email}`).toBe(200);
  const user = await env.DB.prepare(`select id from "user" where email = ?`).bind(email).first<{ id: string }>();
  const member = await env.DB.prepare("select organizationId from member where userId = ?").bind(user!.id).first<{ organizationId: string }>();
  return { browser, userId: user!.id, email, personalOrgId: member!.organizationId };
}

// Membership in D1, written directly (as the organization plugin stores it).
export async function addMembership(userId: string, orgId: string, role: Role): Promise<void> {
  await env.DB.prepare("insert or ignore into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)")
    .bind(`m-${userId}-${orgId}`, orgId, userId, role, new Date().toISOString())
    .run();
}

export async function removeMembership(userId: string, orgId: string): Promise<void> {
  await env.DB.prepare("delete from member where userId = ? and organizationId = ?").bind(userId, orgId).run();
}

export async function setRole(userId: string, orgId: string, role: Role): Promise<void> {
  await env.DB.prepare("update member set role = ? where userId = ? and organizationId = ?").bind(role, userId, orgId).run();
}

// The session's active company, as Better Auth stores it, for every session of the user.
export async function activeCompanies(userId: string): Promise<(string | null)[]> {
  const rows = await env.DB.prepare("select activeOrganizationId from session where userId = ?").bind(userId).all<{ activeOrganizationId: string | null }>();
  return rows.results.map((r) => r.activeOrganizationId);
}

// Register an AI app (Dynamic Client Registration), as Claude or ChatGPT does.
export async function registerOAuthClient(name = "Tenancy test app"): Promise<string> {
  const res = await new Browser().send("/api/auth/oauth2/register", {
    method: "POST",
    noCookies: true,
    json: { client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

export interface Connection {
  token: string;
  // The pages the person was sent to, in order (for example ["/select-company", "/consent"]).
  pages: string[];
}

// Connect an AI app for one company, as a signed-in person: authorize, then the company page
// (choosing `orgId`) and consent if they are shown, then exchange the code for a token.
// Better Auth remembers consent per app, so a second connection may skip the consent page.
export async function connectForCompany(browser: Browser, clientId: string, orgId: string): Promise<Connection> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, scope: "openid offline_access",
    state: "s1", code_challenge: challenge, code_challenge_method: "S256", resource: RESOURCE,
  });
  let next = (await browser.send(`/api/auth/oauth2/authorize?${query}`, { headers: { accept: "text/html" } })).headers.get("location") ?? undefined;
  const pages: string[] = [];
  for (let i = 0; i < 6 && next && !next.startsWith(REDIRECT); i++) {
    const path = new URL(next, BASE).pathname;
    const oauth_query = signedQuery(next);
    pages.push(path);
    if (path === "/select-company") {
      const chosen = await browser.send("/api/auth/organization/set-active", { method: "POST", json: { organizationId: orgId, oauth_query } });
      expect(chosen.status, `choosing ${orgId}`).toBe(200);
      next = ((await (await browser.send("/api/auth/oauth2/continue", { method: "POST", json: { postLogin: true, oauth_query } })).json()) as { url?: string }).url;
    } else if (path === "/consent") {
      next = ((await (await browser.send("/api/auth/oauth2/consent", { method: "POST", json: { accept: true, oauth_query } })).json()) as { url?: string }).url;
    } else {
      throw new Error(`connectForCompany: unexpected page ${path}; sign the person in first`);
    }
  }
  const code = next ? new URL(next).searchParams.get("code") : null;
  expect(code, `the flow stopped after ${pages.join(" -> ") || "authorize"}`).toBeTruthy();
  return { token: await exchangeCode(clientId, code!, verifier), pages };
}

export async function exchangeCode(clientId: string, code: string, verifier: string): Promise<string> {
  const res = await new Browser().send("/api/auth/oauth2/token", {
    method: "POST",
    noCookies: true,
    form: { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: RESOURCE },
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}

// ---------------------------------------------------------------- /mcp with a token

const MCP_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "tenancy-test", version: "1.0.0" },
};

// A tools/call to /mcp with a bearer token (or none), as an MCP client sends it.
export function mcpToolCall(token: string | undefined, tool: string, args: Record<string, unknown> = {}): Promise<Response> {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": tool,
  };
  if (token) headers.authorization = `Bearer ${token}`;
  return new Browser().send("/mcp", {
    method: "POST",
    headers,
    noCookies: true,
    json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args, _meta: MCP_META } },
  });
}

export interface ToolResult {
  content: { type: string; text: string }[];
  structuredContent?: any; // shape differs per tool; each test checks the fields it needs
  isError?: boolean;
}

// The result of a tools/call that must be served (HTTP 200). Served requests read the
// company's tier from Neon, so tests using this need the test database.
export async function mcpToolResult(token: string, tool: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const res = await mcpToolCall(token, tool, args);
  expect(res.status, `${tool} answered ${res.status}`).toBe(200);
  return ((await res.json()) as { result: ToolResult }).result;
}
