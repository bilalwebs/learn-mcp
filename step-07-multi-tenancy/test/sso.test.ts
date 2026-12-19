import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { auth } from "../src/auth";
import { ORG_CLAIM } from "../src/claims";
import { parseTrustedOrigins } from "../src/create-auth";
import { pointAtTestDatabase, testDb } from "./db/support";
import { createFakeIdp, type FakeIdp, type FakeIdpUser } from "./fake-idp";

// Per-company single sign-on (README build step 6), through the real Worker and its D1
// database, with a fake OIDC identity provider (test/fake-idp.ts) in place of Okta or Entra.
// The identity provider lives at this Worker's own origin (under /fake-idp), which Better Auth
// always trusts, so no SSO_TRUSTED_ORIGINS setting is needed. Needs no Neon, except the one
// test that makes a served /mcp request.

const BASE = new URL(env.BETTER_AUTH_URL).origin;
const RESOURCE = `${env.BETTER_AUTH_URL}/mcp`;
const REDIRECT = "http://127.0.0.1:33418/callback";
const RUN = Date.now().toString(36);

// ---------------------------------------------------------------- a browser

// Cookies are kept per Browser, so each one is a separate person's browser.
class Browser {
  readonly jar = new Map<string, string>();

  async send(
    path: string,
    init: { method?: string; json?: unknown; form?: Record<string, string>; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    // Real clients always send Host; a Request built in a test doesn't.
    const headers: Record<string, string> = { host: new URL(BASE).host, origin: BASE, accept: "application/json", ...init.headers };
    if (this.jar.size) headers.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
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
    for (const cookie of res.headers.getSetCookie()) {
      const [pair = ""] = cookie.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (/max-age=0/i.test(cookie) || value === "") this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return res;
  }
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
  JSON.parse(atob((jwt.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;

// ---------------------------------------------------------------- fixtures

let idp: FakeIdp;
let counter = 0;
const unique = (label: string) => `${label}-${RUN}-${++counter}`;

interface Person {
  browser: Browser;
  userId: string;
  // The "Personal company" every email sign-up gets, with the person as its admin.
  orgId: string;
}

async function signUp(label: string): Promise<Person> {
  const email = `${unique(label)}@sso.test`;
  const browser = new Browser();
  const res = await browser.send("/api/auth/sign-up/email", { method: "POST", json: { name: label, email, password: "correct-horse-battery" } });
  expect(res.status).toBe(200);
  const user = await env.DB.prepare(`select id from "user" where email = ?`).bind(email).first<{ id: string }>();
  const member = await env.DB.prepare("select organizationId from member where userId = ?").bind(user!.id).first<{ organizationId: string }>();
  return { browser, userId: user!.id, orgId: member!.organizationId };
}

async function addMember(orgId: string, userId: string, role: string): Promise<void> {
  await env.DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)")
    .bind(unique("m"), orgId, userId, role, new Date().toISOString())
    .run();
}

async function createOrg(name: string): Promise<string> {
  const id = unique("org");
  await env.DB.prepare("insert into organization (id, name, slug, createdAt) values (?, ?, ?, ?)").bind(id, name, id, new Date().toISOString()).run();
  return id;
}

async function setActive(person: Person, orgId: string): Promise<Response> {
  return person.browser.send("/api/auth/organization/set-active", { method: "POST", json: { organizationId: orgId } });
}

async function memberships(userId: string) {
  return (await env.DB.prepare("select organizationId, role from member where userId = ?").bind(userId).all<{ organizationId: string; role: string }>()).results;
}

async function providerRow(providerId: string) {
  return env.DB.prepare("select organizationId, issuer, domain from ssoProvider where providerId = ?").bind(providerId).first<{ organizationId: string | null; issuer: string; domain: string }>();
}

function registerBody(orgId: string | undefined, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    providerId: unique("prov"),
    issuer: idp.issuer,
    domain: "acme.test",
    ...(orgId === undefined ? {} : { organizationId: orgId }),
    oidcConfig: { clientId: idp.clientId, clientSecret: idp.clientSecret },
    ...over,
  };
}

function register(person: Person, body: Record<string, unknown>): Promise<Response> {
  return person.browser.send("/api/auth/sso/register", { method: "POST", json: body });
}

// A company with an admin, and a registered SSO provider, shared by the sign-in tests.
let admin: Person;
let acmeOrg = "";
let otherOrg = "";
const ACME_PROVIDER = `acme-sso-${RUN}`;

beforeAll(async () => {
  idp = await createFakeIdp(`${BASE}/fake-idp`);
  idp.install();

  admin = await signUp("admin");
  acmeOrg = admin.orgId;
  await env.DB.prepare("update organization set name = ? where id = ?").bind("Acme Distribution", acmeOrg).run();
  otherOrg = await createOrg("Other Company");

  const res = await register(admin, registerBody(acmeOrg, { providerId: ACME_PROVIDER }));
  expect(res.status, await res.clone().text()).toBe(200);
});

afterAll(() => idp.uninstall());

// ---------------------------------------------------------------- 1. GET /sso-setup

describe("GET /sso-setup", () => {
  it("tells someone who is signed out to sign in", async () => {
    const res = await new Browser().send("/sso-setup");
    expect(res.status).toBe(401);
    expect(await res.text()).toMatch(/Sign in first/);
  });

  it("refuses a session with no active company", async () => {
    const person = await signUp("no-company");
    await env.DB.prepare("update session set activeOrganizationId = null where userId = ?").bind(person.userId).run();
    const res = await person.browser.send("/sso-setup");
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/no company/i);
  });

  it("refuses a member who is not an admin of the company they are working in", async () => {
    const member = await signUp("member");
    await addMember(acmeOrg, member.userId, "member");
    expect((await setActive(member, acmeOrg)).status).toBe(200);
    const res = await member.browser.send("/sso-setup");
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toMatch(/Only an admin/);
    expect(html).not.toContain("<form");
  });

  it("shows an admin the form, for their company", async () => {
    const res = await admin.browser.send("/sso-setup");
    expect(res.status).toBe(200);
    const html = await res.text();
    for (const label of ["Provider ID", "Issuer URL", "Email domain", "Client ID", "Client secret"]) expect(html).toContain(label);
    expect(html).toContain("Acme Distribution");
    expect(html).toContain('method="post"');
    // Served with the same protective headers as the other pages.
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

// ---------------------------------------------------------------- 2. POST /sso-setup

describe("POST /sso-setup", () => {
  const form = (over: Record<string, string> = {}) => ({
    providerId: unique("setup"),
    issuer: `${BASE}/fake-idp`,
    domain: "setup.test",
    clientId: "fake-idp-client",
    clientSecret: "fake-idp-secret",
    ...over,
  });

  it("refuses a POST sent from another site, and registers nothing", async () => {
    const values = form();
    const res = await admin.browser.send("/sso-setup", { method: "POST", form: values, headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(403);
    expect(await providerRow(values.providerId)).toBeNull();
  });

  it("shows the form again for invalid input, names the fields, and never echoes the secret", async () => {
    const res = await admin.browser.send("/sso-setup", {
      method: "POST",
      form: form({ providerId: "X", issuer: "http://insecure.example", domain: "not a domain", clientSecret: "s3cret-value-123" }),
    });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toMatch(/Some fields are not valid/);
    expect(html).toMatch(/Check:.*Provider ID/);
    expect(html).toContain("<form");
    expect(html).not.toContain("s3cret-value-123");
  });

  it("registers a provider for the admin's own company, then says a second one with the same ID is taken", async () => {
    const values = form();
    const first = await admin.browser.send("/sso-setup", { method: "POST", form: values });
    expect(first.status, await first.clone().text()).toBe(200);
    const html = await first.text();
    expect(html).toContain("Single sign-on is set up");
    expect(html).toContain(`/api/auth/sso/callback/${values.providerId}`);
    expect((await providerRow(values.providerId))?.organizationId).toBe(acmeOrg);

    const again = await admin.browser.send("/sso-setup", { method: "POST", form: values });
    expect(again.status).toBe(409);
    const taken = await again.text();
    expect(taken).toMatch(/already in use/);
    // A friendly sentence, not a raw error from Better Auth or the database.
    expect(taken).not.toMatch(/UNIQUE|constraint|APIError|SQLITE/i);
  });

  it("refuses a non-admin, and a signed-out visitor, with the same Origin", async () => {
    const member = await signUp("setup-member");
    await addMember(acmeOrg, member.userId, "member");
    await setActive(member, acmeOrg);
    const values = form();
    expect((await member.browser.send("/sso-setup", { method: "POST", form: values })).status).toBe(403);
    expect((await new Browser().send("/sso-setup", { method: "POST", form: values })).status).toBe(401);
    expect(await providerRow(values.providerId)).toBeNull();
  });
});

// ---------------------------------------------------------------- 3. /api/auth/sso/register

describe("POST /api/auth/sso/register", () => {
  it("refuses a registration with no organizationId, so no provider is ever global", async () => {
    for (const body of [registerBody(undefined), registerBody("   "), registerBody(undefined, { organizationId: 42 })]) {
      const res = await register(admin, body);
      expect(res.status).toBe(400);
      expect(await res.text()).toMatch(/ORGANIZATION_REQUIRED|linked to a company/);
      expect(await providerRow(String(body.providerId))).toBeNull();
    }
  });

  it("refuses a caller who is not signed in", async () => {
    const res = await new Browser().send("/api/auth/sso/register", { method: "POST", json: registerBody(undefined) });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it("refuses a member who is not an admin of the company, even if they are an admin of their own", async () => {
    const member = await signUp("register-member");
    await addMember(acmeOrg, member.userId, "member");
    const body = registerBody(acmeOrg);
    const res = await register(member, body);
    expect(res.status).toBe(403);
    expect(await providerRow(String(body.providerId))).toBeNull();
  });

  it("refuses someone who is an admin of no company at all", async () => {
    const plain = await signUp("register-plain");
    await env.DB.prepare("update member set role = 'member' where userId = ?").bind(plain.userId).run();
    const body = registerBody(plain.orgId);
    const res = await register(plain, body);
    expect(res.status).toBe(403);
    expect(await providerRow(String(body.providerId))).toBeNull();
  });

  it("refuses an admin registering for a company they do not belong to", async () => {
    const body = registerBody(otherOrg);
    const res = await register(admin, body);
    expect([400, 403]).toContain(res.status);
    expect(await providerRow(String(body.providerId))).toBeNull();
  });

  it("registers a provider at a trusted origin, linked to exactly the company named", async () => {
    const body = registerBody(acmeOrg, { domain: "trusted.test" });
    const res = await register(admin, body);
    expect(res.status, await res.clone().text()).toBe(200);
    const row = await providerRow(String(body.providerId));
    expect(row).toMatchObject({ organizationId: acmeOrg, issuer: idp.issuer, domain: "trusted.test" });
    expect(idp.requests).toContain("GET /.well-known/openid-configuration");
  });

  it("refuses a provider at an origin that is not trusted, without contacting it", async () => {
    const before = idp.requests.length;
    const body = registerBody(acmeOrg, { issuer: "https://untrusted-idp.example" });
    const res = await register(admin, body);
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/discovery_untrusted_origin|not trusted/i);
    expect(await providerRow(String(body.providerId))).toBeNull();
    expect(idp.requests.length).toBe(before);
  });
});

// ---------------------------------------------------------------- 3b. OIDC only

describe("OIDC only: SAML is refused", () => {
  const SAML = { entryPoint: "https://idp.saml.example/sso", cert: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----" };

  // auth.api is what this server's own code calls (src/sso.ts), with the admin's cookie.
  const adminHeaders = () =>
    new Headers({ host: new URL(BASE).host, origin: BASE, cookie: [...admin.browser.jar].map(([k, v]) => `${k}=${v}`).join("; ") });

  it("refuses a registration with a samlConfig over HTTP, with or without an oidcConfig", async () => {
    for (const body of [registerBody(acmeOrg, { samlConfig: SAML }), registerBody(acmeOrg, { samlConfig: SAML, oidcConfig: undefined })]) {
      const res = await register(admin, body);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("SAML_NOT_SUPPORTED");
      expect(await providerRow(String(body.providerId))).toBeNull();
    }
  });

  it("refuses a samlConfig through auth.api.registerSSOProvider() too", async () => {
    const body = registerBody(acmeOrg, { samlConfig: SAML });
    await expect(auth.api.registerSSOProvider({ body, headers: adminHeaders() })).rejects.toMatchObject({
      statusCode: 400,
      body: { code: "SAML_NOT_SUPPORTED" },
    });
    expect(await providerRow(String(body.providerId))).toBeNull();
  });

  it("still registers an OIDC provider, over HTTP and through auth.api", async () => {
    const overHttp = registerBody(acmeOrg);
    const res = await register(admin, overHttp);
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await providerRow(String(overHttp.providerId)))?.organizationId).toBe(acmeOrg);

    const direct = registerBody(acmeOrg);
    const created = await auth.api.registerSSOProvider({ body: direct, headers: adminHeaders() });
    expect(created).toMatchObject({ providerId: direct.providerId });
    expect((await providerRow(String(direct.providerId)))?.organizationId).toBe(acmeOrg);
  });

  it("refuses adding SAML to an existing OIDC provider, and still allows an OIDC update", async () => {
    const body = registerBody(acmeOrg, { domain: "before.test" });
    expect((await register(admin, body)).status).toBe(200);

    const addSaml = await admin.browser.send("/api/auth/sso/update-provider", { method: "POST", json: { providerId: body.providerId, samlConfig: SAML } });
    expect(addSaml.status).toBe(400);
    expect(await addSaml.text()).toContain("SAML_NOT_SUPPORTED");
    const stored = await env.DB.prepare("select samlConfig from ssoProvider where providerId = ?").bind(body.providerId).first<{ samlConfig: string | null }>();
    expect(stored?.samlConfig ?? null).toBeNull();

    const changeDomain = await admin.browser.send("/api/auth/sso/update-provider", { method: "POST", json: { providerId: body.providerId, domain: "after.test" } });
    expect(changeDomain.status, await changeDomain.clone().text()).toBe(200);
    expect((await providerRow(String(body.providerId)))?.domain).toBe("after.test");
  });
});

// ---------------------------------------------------------------- 4. parseTrustedOrigins

describe("parseTrustedOrigins()", () => {
  // The parser logs what it leaves out; keep the test output quiet and check the logging.
  const silence = () => vi.spyOn(console, "error").mockImplementation(() => {});

  it("gives an empty list for an empty or missing setting", () => {
    expect(parseTrustedOrigins(undefined)).toEqual([]);
    expect(parseTrustedOrigins("")).toEqual([]);
  });

  it("ignores whitespace and empty entries", () => {
    expect(parseTrustedOrigins("   ")).toEqual([]);
    expect(parseTrustedOrigins(" , ,\n,\t")).toEqual([]);
    expect(parseTrustedOrigins("  https://a.example  ,  ,https://b.example\n")).toEqual(["https://a.example", "https://b.example"]);
  });

  it("removes duplicates, including ones that differ only in case or a trailing slash", () => {
    expect(parseTrustedOrigins("https://a.example, https://A.example/, https://a.example")).toEqual(["https://a.example"]);
  });

  it("leaves out invalid URLs, and anything that is not a plain https origin", () => {
    const log = silence();
    try {
      const bad = [
        "not a url",
        "http://insecure.example",
        "ftp://files.example",
        "https://a.example/path",
        "https://a.example?x=1",
        "https://a.example#frag",
        "https://user:pass@a.example",
        "https://*.example.com",
      ];
      expect(parseTrustedOrigins(bad.join(","))).toEqual([]);
      expect(log).toHaveBeenCalledTimes(bad.length);
      // A bad entry does not stop the good ones next to it.
      expect(parseTrustedOrigins("nonsense, https://good.example")).toEqual(["https://good.example"]);
    } finally {
      log.mockRestore();
    }
  });

  it("keeps valid https origins, with their port", () => {
    expect(parseTrustedOrigins("https://dev-123456.okta.com,https://login.microsoftonline.com, https://idp.example:8443")).toEqual([
      "https://dev-123456.okta.com",
      "https://login.microsoftonline.com",
      "https://idp.example:8443",
    ]);
  });
});

// ---------------------------------------------------------------- the OAuth flow, by SSO

type Page = (path: string, oauthQuery: string) => Promise<{ url?: string }>;

async function registerOAuthClient(): Promise<string> {
  const res = await new Browser().send("/api/auth/oauth2/register", {
    method: "POST",
    json: {
      client_name: "SSO test app",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

const PAGES = new Set(["/sign-in", "/consent", "/select-company"]);

// An AI app connects, and the person signs in through their company's identity provider. The
// browser goes: authorize -> /sign-in -> SSO sign-in with the signed oauth_query -> identity
// provider -> callback -> the pages that follow (company choice, consent) -> code and token.
async function connectViaSso(options: {
  browser: Browser;
  clientId: string;
  providerId: string;
  user: FakeIdpUser;
  onPage: Page;
}): Promise<{ pages: string[]; code: string | null; verifier: string }> {
  const { browser, clientId, providerId, user, onPage } = options;
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, scope: "openid offline_access",
    state: "s1", code_challenge: challenge, code_challenge_method: "S256", resource: RESOURCE,
  });
  const authorize = await browser.send(`/api/auth/oauth2/authorize?${query}`, { headers: { accept: "text/html" } });
  const signInUrl = authorize.headers.get("location");
  expect(new URL(signInUrl ?? "", BASE).pathname).toBe("/sign-in");

  // What the sign-in page's script sends: the provider ID and the signed query.
  const start = await browser.send("/api/auth/sign-in/sso", {
    method: "POST",
    json: { providerId, callbackURL: "/sign-in", oauth_query: signedQuery(signInUrl!) },
  });
  expect(start.status, await start.clone().text()).toBe(200);
  const { url } = (await start.json()) as { url: string };

  // The person signs in at the identity provider, which sends the browser back with a code.
  const back = new URL(idp.authorize(url, user));
  // A real browser navigates to the callback. The OAuth plugin answers a navigation with a
  // redirect onwards, and anything else with JSON, so send what a browser sends.
  const callback = await browser.send(back.pathname + back.search, { headers: { accept: "text/html", "sec-fetch-mode": "navigate" } });
  let next = callback.headers.get("location") ?? undefined;

  const pages: string[] = [];
  for (let i = 0; i < 8 && next && !next.startsWith(REDIRECT); i++) {
    const target = new URL(next, BASE);
    if (PAGES.has(target.pathname)) {
      pages.push(target.pathname);
      expect(target.pathname, "the OAuth flow was not resumed after single sign-on").not.toBe("/sign-in");
      next = (await onPage(target.pathname, signedQuery(next))).url;
    } else {
      next = (await browser.send(target.pathname + target.search, { headers: { accept: "text/html" } })).headers.get("location") ?? undefined;
    }
  }
  const code = next ? new URL(next).searchParams.get("code") : null;
  return { pages, code, verifier };
}

async function exchange(clientId: string, code: string, verifier: string): Promise<string> {
  const res = await new Browser().send("/api/auth/oauth2/token", {
    method: "POST",
    form: { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: RESOURCE },
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}

// The pages a person goes through: approve the app, and (if asked) choose a company.
function pagesFor(browser: Browser, choose?: string): Page {
  return async (path, oauth_query) => {
    if (path === "/select-company") {
      if (!choose) return {};
      await browser.send("/api/auth/organization/set-active", { method: "POST", json: { organizationId: choose, oauth_query } });
      return (await browser.send("/api/auth/oauth2/continue", { method: "POST", json: { postLogin: true, oauth_query } })).json();
    }
    expect(path).toBe("/consent");
    return (await browser.send("/api/auth/oauth2/consent", { method: "POST", json: { accept: true, oauth_query } })).json();
  };
}

function newIdpUser(label: string): FakeIdpUser {
  return { sub: unique(`sub-${label}`), email: `${unique(label)}@acme.test`, name: label };
}

async function userIdOf(email: string): Promise<string> {
  const row = await env.DB.prepare(`select id from "user" where email = ?`).bind(email).first<{ id: string }>();
  expect(row, `no user for ${email}`).toBeTruthy();
  return row!.id;
}

async function personalOrgCount(userId: string): Promise<number> {
  const row = await env.DB.prepare("select count(*) as n from organization where slug = ?").bind(`personal-${userId}`).first<{ n: number }>();
  return row!.n;
}

// ---------------------------------------------------------------- 5, 10. first SSO login

describe("a first single sign-on login", () => {
  const user = newIdpUser("first");
  let clientId = "";
  let browser: Browser;
  let userId = "";
  let result: Awaited<ReturnType<typeof connectViaSso>>;
  let token = "";

  beforeAll(async () => {
    clientId = await registerOAuthClient();
    browser = new Browser();
    result = await connectViaSso({ browser, clientId, providerId: ACME_PROVIDER, user, onPage: pagesFor(browser) });
    expect(result.code, `flow stopped after ${result.pages.join(" -> ")}`).toBeTruthy();
    token = await exchange(clientId, result.code!, result.verifier);
    userId = await userIdOf(user.email);
  });

  it("puts the person in exactly one company, the provider's, as a member", async () => {
    expect(await memberships(userId)).toEqual([{ organizationId: acmeOrg, role: "member" }]);
  });

  it("creates no Personal company for them", async () => {
    expect(await personalOrgCount(userId)).toBe(0);
  });

  it("makes the provider's company the session's active company", async () => {
    const rows = (await env.DB.prepare("select activeOrganizationId from session where userId = ?").bind(userId).all<{ activeOrganizationId: string | null }>()).results;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.activeOrganizationId).toBe(acmeOrg);
  });

  it("links the identity provider's account to the new user", async () => {
    const account = await env.DB.prepare("select accountId from account where userId = ? and providerId = ?").bind(userId, ACME_PROVIDER).first<{ accountId: string }>();
    expect(account?.accountId).toBe(user.sub);
  });

  it("resumes the AI app's OAuth flow: straight to consent, with no company to choose", async () => {
    expect(result.pages).toEqual(["/consent"]);
  });

  it("issues a token for this server, for the provider's company", async () => {
    const claims = claimsOf(token);
    expect(claims.sub).toBe(userId);
    expect(claims[ORG_CLAIM]).toBe(acmeOrg);
    expect([claims.aud].flat()).toContain(RESOURCE);
  });

  it("refuses an oauth_query whose signature was changed", async () => {
    const res = await new Browser().send("/api/auth/sign-in/sso", {
      method: "POST",
      json: { providerId: ACME_PROVIDER, callbackURL: "/sign-in", oauth_query: `client_id=${clientId}&sig=forged` },
    });
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------- 6. existing SSO user

describe("a person who has signed in through single sign-on before", () => {
  const user = newIdpUser("again");
  let clientId = "";

  beforeAll(async () => {
    clientId = await registerOAuthClient();
    const first = new Browser();
    const flow = await connectViaSso({ browser: first, clientId, providerId: ACME_PROVIDER, user, onPage: pagesFor(first) });
    expect(flow.code).toBeTruthy();
  });

  it("signs in as the same user, with the same single membership and no new company", async () => {
    const userId = await userIdOf(user.email);
    const before = await memberships(userId);
    expect(before).toEqual([{ organizationId: acmeOrg, role: "member" }]);

    // A new AI app, so consent is asked again (Better Auth remembers consent per app).
    const appId = await registerOAuthClient();
    const browser = new Browser();
    const flow = await connectViaSso({ browser, clientId: appId, providerId: ACME_PROVIDER, user, onPage: pagesFor(browser) });
    expect(flow.pages).toEqual(["/consent"]);
    const token = await exchange(appId, flow.code!, flow.verifier);

    expect(await userIdOf(user.email)).toBe(userId);
    expect(await memberships(userId)).toEqual(before);
    expect(await personalOrgCount(userId)).toBe(0);
    const accounts = await env.DB.prepare("select count(*) as n from account where userId = ? and providerId = ?").bind(userId, ACME_PROVIDER).first<{ n: number }>();
    expect(accounts!.n).toBe(1);
    expect(claimsOf(token)[ORG_CLAIM]).toBe(acmeOrg);
  });
});

// ---------------------------------------------------------------- 7. several companies

describe("a person who belongs to several companies", () => {
  const user = newIdpUser("multi");
  let clientId = "";
  let userId = "";

  beforeAll(async () => {
    clientId = await registerOAuthClient();
    const first = new Browser();
    const flow = await connectViaSso({ browser: first, clientId, providerId: ACME_PROVIDER, user, onPage: pagesFor(first) });
    expect(flow.code).toBeTruthy();
    userId = await userIdOf(user.email);
    await addMember(otherOrg, userId, "member");
  });

  it("is asked which company to connect to, and the choice decides the token's company", async () => {
    for (const choice of [otherOrg, acmeOrg]) {
      // A new AI app each time, so consent is asked (Better Auth remembers consent per app).
      const appId = await registerOAuthClient();
      const browser = new Browser();
      const flow = await connectViaSso({ browser, clientId: appId, providerId: ACME_PROVIDER, user, onPage: pagesFor(browser, choice) });
      expect(flow.pages).toEqual(["/select-company", "/consent"]);
      const token = await exchange(appId, flow.code!, flow.verifier);
      expect(claimsOf(token)[ORG_CLAIM]).toBe(choice);
    }
  });

  it("still has just the two memberships and no Personal company", async () => {
    expect((await memberships(userId)).map((m) => m.organizationId).sort()).toEqual([acmeOrg, otherOrg].sort());
    expect(await personalOrgCount(userId)).toBe(0);
  });
});

// ---------------------------------------------------------------- 8. pending invitation

describe("a person with a pending invitation to the provider's company", () => {
  const user = newIdpUser("invited");
  let clientId = "";
  let browser: Browser;
  let userId = "";
  let result: Awaited<ReturnType<typeof connectViaSso>>;

  beforeAll(async () => {
    // The plugin never adds someone with a pending, unexpired invitation to that company.
    await env.DB.prepare(
      "insert into invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId) values (?, ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(unique("inv"), acmeOrg, user.email, "member", "pending", new Date(Date.now() + 86_400_000).toISOString(), new Date().toISOString(), admin.userId)
      .run();
    clientId = await registerOAuthClient();
    browser = new Browser();
    // They are offered no company to choose, so the flow stops at the company page.
    result = await connectViaSso({ browser, clientId, providerId: ACME_PROVIDER, user, onPage: pagesFor(browser) });
    userId = await userIdOf(user.email);
  });

  it("is not added to the company, and gets no Personal company either", async () => {
    expect(await memberships(userId)).toEqual([]);
    expect(await personalOrgCount(userId)).toBe(0);
  });

  it("is sent to the company page and gets no token", async () => {
    expect(result.pages).toEqual(["/select-company"]);
    expect(result.code).toBeNull();
  });

  it("cannot choose the company they are not a member of", async () => {
    const res = await browser.send("/api/auth/organization/set-active", { method: "POST", json: { organizationId: acmeOrg } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await memberships(userId)).toEqual([]);
  });

  it("joins, with the invited role, by accepting the invitation on the server's page", async () => {
    const res = await browser.send("/accept-invitation", {
      method: "POST",
      form: { id: (await env.DB.prepare("select id from invitation where email = ?").bind(user.email).first<{ id: string }>())!.id },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await memberships(userId)).toEqual([{ organizationId: acmeOrg, role: "member" }]);
  });
});

// ---------------------------------------------------------------- 9. removed member

describe("a member who is removed from the company", () => {
  const user = newIdpUser("removed");
  let token = "";
  let userId = "";

  function mcp(method: string) {
    return new Browser().send("/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        authorization: `Bearer ${token}`,
      },
      json: {
        jsonrpc: "2.0", id: 1, method, params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
          },
        },
      },
    });
  }

  beforeAll(async () => {
    const clientId = await registerOAuthClient();
    const browser = new Browser();
    const flow = await connectViaSso({ browser, clientId, providerId: ACME_PROVIDER, user, onPage: pagesFor(browser) });
    expect(flow.code).toBeTruthy();
    token = await exchange(clientId, flow.code!, flow.verifier);
    userId = await userIdOf(user.email);
    // Every served /mcp request reads the company's tier from Neon.
    if (testDb) pointAtTestDatabase();
  });

  it.skipIf(!testDb)("can use the server with their token while they are a member", async () => {
    expect((await mcp("tools/list")).status).toBe(200);
  });

  it("is refused on the very next call once removed, with the same token", async () => {
    await env.DB.prepare("delete from member where userId = ? and organizationId = ?").bind(userId, acmeOrg).run();
    expect((await mcp("tools/list")).status).toBe(403);
  });
});
