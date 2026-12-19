// The pages mcp() sends a person to during the OAuth flow (loginPage, consentPage
// and postLogin.page in auth.ts). Better Auth has no built-in UI, so these are plain HTML.
//
// How the flow reaches them: /api/auth/oauth2/authorize redirects the browser here
// with a signed copy of the original authorization request in the query string
// (its "sig" covers every parameter listed in "ba_param"). Each form posts that
// signed query back as oauth_query, so Better Auth can resume the same request
// after sign-in or consent. The script mirrors buildSignedOAuthQuery from
// @better-auth/oauth-provider/client: it sends only the signed parameters, because
// any extra parameter would make the signature check fail.
//
// Nothing from the request is written into the HTML on the server. The page reads
// the client ID and scopes from its own URL and shows them with textContent, so a
// crafted query can't inject markup.

import { env } from "cloudflare:workers";
import { auth } from "./auth";
import { acceptInvitation } from "./invitations";
import { SSO_REGISTRATION_MESSAGES, registerCompanySsoProvider, type SsoRegistrationFailure } from "./sso";

// Shared by both pages. Better Auth answers a fetch() with { redirect: true, url }
// instead of an HTTP redirect, so the script follows the URL itself.
const SCRIPT_HELPERS = `
function signedQuery() {
  const params = new URLSearchParams(location.search);
  if (!params.has("sig")) return undefined;
  const signed = new Set(params.getAll("ba_param"));
  if (signed.size === 0) return undefined;
  const out = new URLSearchParams();
  for (const [key, value] of params) {
    if (key === "sig" || key === "ba_param" || signed.has(key)) out.append(key, value);
  }
  return out.toString();
}

async function post(path, body) {
  const res = await fetch("/api/auth" + path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, oauth_query: signedQuery() }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error_description || data.error || "Request failed (" + res.status + ")");
  return data;
}

function follow(data, fallback) {
  if (data && data.redirect && typeof data.url === "string") location.href = data.url;
  else show(fallback);
}

function show(message) {
  document.getElementById("message").textContent = message;
}

function onSubmit(id, handler) {
  document.getElementById(id).addEventListener("submit", async (event) => {
    event.preventDefault();
    show("");
    try {
      await handler(new FormData(event.target));
    } catch (error) {
      show(error.message);
    }
  });
}
`;

const SIGN_IN_SCRIPT = `
onSubmit("sign-in", async (form) => {
  const data = await post("/sign-in/email", { email: form.get("email"), password: form.get("password") });
  follow(data, "Signed in. You can close this tab.");
});

onSubmit("sign-up", async (form) => {
  const data = await post("/sign-up/email", {
    name: form.get("name"),
    email: form.get("email"),
    password: form.get("password"),
  });
  follow(data, "Account created. You can close this tab.");
});

// Single sign-on: Better Auth answers with the identity provider's URL, which follow() opens.
// post() adds the signed OAuth query, so after the identity provider the AI app's sign-in
// carries on as it does after the forms above. "/sign-in" is only the fallback callback.
onSubmit("sign-in-sso", async (form) => {
  const data = await post("/sign-in/sso", { providerId: form.get("providerId"), callbackURL: "/sign-in" });
  follow(data, "Redirecting to your company's sign-in…");
});
`;

const CONSENT_SCRIPT = `
const params = new URLSearchParams(location.search);
document.getElementById("client").textContent = params.get("client_id") || "(unknown app)";
document.getElementById("scopes").textContent = params.get("scope") || "(none)";

async function decide(accept) {
  show("");
  try {
    follow(await post("/oauth2/consent", { accept }), accept ? "Approved." : "Denied.");
  } catch (error) {
    show(error.message);
  }
}

document.getElementById("allow").addEventListener("click", () => decide(true));
document.getElementById("deny").addEventListener("click", () => decide(false));
`;

const SIGN_IN_BODY = `
<h1>Sign in to Stockroom notes</h1>
<p>An AI app wants to connect to your notes. Sign in, or create an account, to continue.</p>

<form id="sign-in">
  <h2>Sign in</h2>
  <label>Email <input name="email" type="email" autocomplete="email" required></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
  <button type="submit">Sign in</button>
</form>

<form id="sign-up">
  <h2>Create an account</h2>
  <label>Name <input name="name" autocomplete="name" required maxlength="100"></label>
  <label>Email <input name="email" type="email" autocomplete="email" required></label>
  <label>Password <input name="password" type="password" autocomplete="new-password" required minlength="8" maxlength="128"></label>
  <button type="submit">Create account</button>
</form>

<form id="sign-in-sso">
  <h2>Sign in with your company</h2>
  <p>If your company has set up single sign-on, enter the provider ID your admin gave you.</p>
  <label>Provider ID <input name="providerId" autocomplete="off" required pattern="[a-z0-9][a-z0-9\\-]{2,62}" maxlength="63"></label>
  <button type="submit">Continue with your company</button>
</form>

<p id="message" role="status"></p>
`;

const CONSENT_BODY = `
<h1>Allow access?</h1>
<p>The app <strong id="client"></strong> is asking to use your Stockroom notes.</p>
<p>Requested access: <code id="scopes"></code></p>
<p>Only allow apps you added yourself, such as Claude or ChatGPT.</p>
<button id="allow" type="button">Allow</button>
<button id="deny" type="button">Deny</button>
<p id="message" role="status"></p>
`;

// The company the AI app connects to (postLogin.page in auth.ts). The user's companies
// come from Better Auth's /organization/list; set-active checks membership on the
// server, so a forged ID is refused. Then /oauth2/continue resumes the flow, and the
// chosen company ends up in the access token.
const SELECT_COMPANY_SCRIPT = `
// Choosing takes two requests, and only the second carries the OAuth query:
//   1. set-active, WITHOUT oauth_query. set-active re-sets the session cookie, and Better
//      Auth's OAuth plugin resumes the flow on any response that sets it when the body has an
//      oauth_query. It would resume as a fresh authorize, not as a post-login continuation, so
//      postLogin.shouldRedirect (create-auth.ts) would send a person in several companies back
//      to this page: a click would reload the same page and seem to do nothing.
//   2. /oauth2/continue with postLogin and the OAuth query (post() adds it), which resumes the
//      flow as a continuation, on to consent and back to the AI app.
async function choose(organizationId, button) {
  show("");
  for (const b of document.querySelectorAll("#companies button")) b.disabled = true;
  button.setAttribute("aria-busy", "true");
  try {
    const res = await fetch("/api/auth/organization/set-active", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ organizationId }),
    });
    const chosen = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(chosen.message || "Could not choose that company (" + res.status + ").");
    follow(await post("/oauth2/continue", { postLogin: true }), "Company chosen. You can close this tab.");
  } catch (error) {
    for (const b of document.querySelectorAll("#companies button")) b.disabled = false;
    button.removeAttribute("aria-busy");
    show(error.message);
  }
}

// For one company: the signed-in person's role there and its admins' emails, so two companies
// with the same name (every sign-up gets a "Personal company") can be told apart. Only a
// member may list a company's members, and only the person's own companies are listed here.
async function getJson(path) {
  const res = await fetch("/api/auth" + path, { credentials: "same-origin" });
  if (!res.ok) throw new Error("Request failed (" + res.status + ")");
  return res.json();
}
async function describeCompany(org, me) {
  const { members } = await getJson("/organization/list-members?organizationId=" + encodeURIComponent(org.id));
  const isAdmin = (m) => String(m.role).split(",").map((r) => r.trim()).includes("admin");
  const mine = members.find((m) => m.userId === me);
  const admins = members.filter(isAdmin).map((m) => (m.userId === me ? "you" : (m.user && m.user.email) || "someone"));
  const parts = [];
  if (admins.length > 0) parts.push("Admin: " + admins.join(", "));
  if (mine) parts.push("Your role: " + mine.role);
  return parts.join(" \\u00b7 ");
}

(async () => {
  const list = document.getElementById("companies");
  try {
    const res = await fetch("/api/auth/organization/list", { credentials: "same-origin" });
    if (!res.ok) throw new Error("Could not load your companies (" + res.status + "). Sign in again.");
    const orgs = await res.json();
    if (!Array.isArray(orgs) || orgs.length === 0) {
      show("You don't belong to a company yet, so this app can't connect.");
      return;
    }
    const session = await getJson("/get-session").catch(() => null);
    const me = session && session.user ? session.user.id : null;
    for (const org of orgs) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.organizationId = org.id;
      const name = document.createElement("strong");
      name.textContent = org.name;
      const details = document.createElement("small");
      details.className = "details";
      button.append(name, details);
      button.addEventListener("click", () => choose(org.id, button));
      const item = document.createElement("li");
      item.appendChild(button);
      list.appendChild(item);
      // The details help tell companies apart; the button works without them.
      describeCompany(org, me).then((text) => { details.textContent = text; }).catch(() => {});
    }
  } catch (error) {
    show(error.message);
  }
})();
`;

const SELECT_COMPANY_BODY = `
<h1>Choose a company</h1>
<p>The AI app will work with this company's sales data until you disconnect it. To work in another company later, disconnect and connect again.</p>
<ul id="companies"></ul>
<p id="message" role="status"></p>
`;

// One HTML document with a per-response nonce, so the Content-Security-Policy can
// allow this page's own inline script and nothing else.
function page(title: string, body: string, script: string): Response {
  const nonce = crypto.randomUUID();
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 28rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
  form { margin: 1.5rem 0; }
  label { display: block; margin: 0.5rem 0; }
  input { display: block; width: 100%; padding: 0.4rem; box-sizing: border-box; }
  button { margin-top: 0.5rem; padding: 0.4rem 1rem; }
  #companies { list-style: none; padding: 0; }
  #companies button { width: 100%; text-align: left; }
  button small { display: block; font-weight: normal; opacity: 0.8; }
  #message { color: #b00020; }
</style>
</head>
<body>
${body}
<script nonce="${nonce}">${SCRIPT_HELPERS}${script}</script>
</body>
</html>`;

  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Inline styles are this page's own; scripts need the nonce; fetch() may only
      // reach this Worker; no other site may frame the page (clickjacking on Allow).
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "x-frame-options": "DENY",
      // The URL carries a signed authorization request: don't cache the page or send
      // the URL to other sites as a referrer. "same-origin", not "no-referrer": with
      // "no-referrer" a browser sends `Origin: null` on this page's own form POSTs (Fetch
      // standard, "append a request Origin header"), so the accept-invitation and SSO setup
      // forms could never pass their same-origin check. "same-origin" still sends other
      // sites no referrer at all.
      "cache-control": "no-store",
      "referrer-policy": "same-origin",
    },
  });
}

export function signInPage(): Response {
  return page("Sign in", SIGN_IN_BODY, SIGN_IN_SCRIPT);
}

export function consentPage(): Response {
  return page("Allow access", CONSENT_BODY, CONSENT_SCRIPT);
}

export function selectCompanyPage(): Response {
  return page("Choose a company", SELECT_COMPANY_BODY, SELECT_COMPANY_SCRIPT);
}

// ---- Accept an invitation (README build step 5) ----
//
// An admin's invite_member tool call creates an invitation; this server sends no email, so the
// admin shares this page's link (…/accept-invitation?id=<invitation id>) with the person.
//
//   GET  shows the invitation and an Accept button (opening a link never joins a company)
//   POST accepts it, through acceptInvitation() in invitations.ts
//
// The person must be signed in to this server, and the invitation is accepted only if their
// email matches the one it was sent to. An invitation for another email is shown exactly like
// one that does not exist, so a forwarded or guessed link does not reveal that it is real.
//
// This page is rendered on the server, so everything it shows is either fixed text or escaped.

const INVITATION_ID = /^[A-Za-z0-9_-]{1,128}$/;

// Whether a form POST came from one of this server's own pages, the check against cross-site
// request forgery for the pages whose forms post back to themselves (accept invitation, SSO
// setup). Both headers below are set by the browser, and a page on another site can't set them.
//   - Origin naming a site: it must be this server, as the request reached it or as configured
//     (BETTER_AUTH_URL), so a custom domain in front of the Worker still matches.
//   - Origin "null" or missing: browsers send "null" for a form POST from a page whose
//     referrer policy is "no-referrer", and from sandboxed or privacy-sensitive contexts. Then
//     only Sec-Fetch-Site decides: it must say "same-origin". A cross-site page, including a
//     sandboxed one, gets "cross-site", and a client that sends neither header is refused.
function isSameOriginFormPost(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== "null") {
    const allowed = new Set([new URL(request.url).origin]);
    try {
      allowed.add(new URL(env.BETTER_AUTH_URL).origin);
    } catch {
      // A malformed BETTER_AUTH_URL adds nothing; the request's own origin still applies.
    }
    return allowed.has(origin);
  }
  return request.headers.get("sec-fetch-site") === "same-origin";
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function invitationPage(status: number, title: string, body: string): Response {
  const res = page(title, body, "");
  return new Response(res.body, { status, headers: res.headers });
}

const SIGN_IN_FIRST_BODY = `
<h1>Sign in to accept this invitation</h1>
<p>You need to be signed in to this server, with the email address the invitation was sent to.</p>
<p><a href="/sign-in">Sign in or create an account</a>, then open the invitation link again.</p>
`;

// One message for "no such invitation" and "this invitation is for someone else".
const NOT_FOUND_BODY = `
<h1>Invitation not found</h1>
<p>This invitation doesn't exist, or it was sent to a different email address.</p>
<p>Check that you are signed in with the address the invitation was sent to, then open the link again.
If it still doesn't work, ask the company's admin to send you a new invitation.</p>
`;

const EXPIRED_BODY = `
<h1>This invitation has expired</h1>
<p>Invitations stay open for 48 hours. Ask the company's admin to send you a new one.</p>
`;

const NOT_PENDING_BODY = `
<h1>This invitation has already been used</h1>
<p>It was accepted already, or it is no longer open. If you are already a member of the company,
connect your AI app again and choose that company.</p>
`;

const ALREADY_MEMBER_BODY = `
<h1>You are already a member</h1>
<p>You already belong to this company, so there is nothing to accept. Connect your AI app again
and choose this company to work in it.</p>
`;

function acceptFormBody(invitationId: string, email: string): string {
  return `
<h1>Accept an invitation</h1>
<p>You are signed in as <strong>${escapeHtml(email)}</strong>. Accept the invitation to join the company that invited you.</p>
<form method="post">
  <input type="hidden" name="id" value="${escapeHtml(invitationId)}">
  <button type="submit">Accept invitation</button>
</form>
`;
}

function acceptedBody(role: string): string {
  return `
<h1>Invitation accepted</h1>
<p>You are now a ${escapeHtml(role)} of the company. To work in it, disconnect your AI app from this server,
connect again and choose this company.</p>
`;
}

// Serve GET and POST /accept-invitation. The signed-in user comes from Better Auth's session
// cookie, never from the request's query or form; the only thing taken from the request is
// which invitation it is.
export async function acceptInvitationPage(request: Request): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
  }

  // The accept form posts back to this same page. A POST from any other site is refused, as
  // the session cookie alone does not prove the person meant to accept.
  if (request.method === "POST" && !isSameOriginFormPost(request)) {
    return invitationPage(403, "Not allowed", "<h1>Not allowed</h1><p>Open the invitation link again and accept it from this page.</p>");
  }

  const invitationId =
    request.method === "POST"
      ? String((await request.formData().catch(() => new FormData())).get("id") ?? "")
      : (new URL(request.url).searchParams.get("id") ?? "");
  if (!INVITATION_ID.test(invitationId)) return invitationPage(404, "Invitation not found", NOT_FOUND_BODY);

  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  const user = session?.user;
  if (!user?.id || !user.email) return invitationPage(401, "Sign in first", SIGN_IN_FIRST_BODY);

  if (request.method === "GET") return invitationPage(200, "Accept an invitation", acceptFormBody(invitationId, user.email));

  const result = await acceptInvitation(invitationId, { userId: user.id, email: user.email });
  if (result.ok) return invitationPage(200, "Invitation accepted", acceptedBody(result.role));
  switch (result.reason) {
    case "not_found":
      return invitationPage(404, "Invitation not found", NOT_FOUND_BODY);
    case "expired":
      return invitationPage(410, "Invitation expired", EXPIRED_BODY);
    case "not_pending":
      return invitationPage(409, "Invitation already used", NOT_PENDING_BODY);
    case "already_member":
      return invitationPage(409, "Already a member", ALREADY_MEMBER_BODY);
  }
}

// ---- Set up single sign-on for a company (README build step 6) ----
//
// A company admin links their company's own OIDC identity provider here, so its staff can sign
// in through it and join the company as members.
//
//   GET  shows the form, to a signed-in admin of the company their session is in
//   POST registers the provider, through registerCompanySsoProvider() in sso.ts
//
// All registration rules (company from the session, admin re-checked, input validated, the
// plugin's errors turned into short reasons) live in sso.ts. This page only shows the form and
// the result. Like the invitation page, it is rendered on the server and escapes what it shows.
// The client secret is never written back into the page.

// The form's fields, in order, with their labels (also used to name invalid fields).
const SSO_FIELDS = [
  { name: "providerId", label: "Provider ID", type: "text", hint: "3 to 63 lower-case letters, digits or hyphens, for example stockroom-retailer" },
  { name: "issuer", label: "Issuer URL", type: "url", hint: "The identity provider's issuer, starting with https://" },
  { name: "domain", label: "Email domain", type: "text", hint: "Your staff's email domain, for example retailer.example" },
  { name: "clientId", label: "Client ID", type: "text", hint: "From the app you created at the identity provider" },
  { name: "clientSecret", label: "Client secret", type: "password", hint: "From the same app. It is stored by this server and never shown again" },
] as const;
type SsoFieldName = (typeof SSO_FIELDS)[number]["name"];

// The HTTP status shown with each refusal.
const SSO_FAILURE_STATUS: Record<SsoRegistrationFailure, number> = {
  not_signed_in: 401,
  no_company: 400,
  not_admin: 403,
  invalid_input: 400,
  provider_id_taken: 409,
  discovery_failed: 400,
  registration_failed: 500,
};

// Whether the signed-in user is an admin of the company their session is in, and its name.
// Only decides whether the GET page shows the form; registerCompanySsoProvider() checks the
// admin role again itself when the form is posted.
async function ssoSetupCompany(request: Request): Promise<{ ok: true; companyName: string } | { ok: false; reason: SsoRegistrationFailure }> {
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  if (!session) return { ok: false, reason: "not_signed_in" };
  const organizationId = session.session.activeOrganizationId;
  if (typeof organizationId !== "string" || organizationId.length === 0) return { ok: false, reason: "no_company" };
  const { adapter } = await auth.$context;
  const membership = await adapter.findOne<{ role: string }>({
    model: "member",
    where: [
      { field: "userId", value: session.user.id },
      { field: "organizationId", value: organizationId },
    ],
  });
  // A member's role can be a comma-separated list, as in invitations.ts.
  const isAdmin = membership?.role.split(",").map((r) => r.trim()).includes("admin") ?? false;
  if (!isAdmin) return { ok: false, reason: "not_admin" };
  const company = await adapter.findOne<{ name: string }>({ model: "organization", where: [{ field: "id", value: organizationId }] });
  return { ok: true, companyName: company?.name ?? "your company" };
}

function ssoFormBody(companyName: string, values: Partial<Record<SsoFieldName, string>>, problem = ""): string {
  const fields = SSO_FIELDS.map(
    (f) => `
  <label>${f.label}
    <input name="${f.name}" type="${f.type}" required autocomplete="off"${f.name === "clientSecret" ? "" : ` value="${escapeHtml(values[f.name] ?? "")}"`}>
    <small>${escapeHtml(f.hint)}</small>
  </label>`,
  ).join("");
  return `
<h1>Set up single sign-on</h1>
<p>Link <strong>${escapeHtml(companyName)}</strong>'s own identity provider (OIDC). Staff who sign in through it join this company as members.</p>
<p>At your identity provider, set the redirect URI to this server's address followed by <code>/api/auth/sso/callback/</code> and your provider ID.</p>
${problem ? `<p id="message">${problem}</p>` : ""}
<form method="post">${fields}
  <button type="submit">Set up single sign-on</button>
</form>
`;
}

function ssoRefusedBody(reason: SsoRegistrationFailure): string {
  const signInLink = reason === "not_signed_in" ? `<p><a href="/sign-in">Sign in</a>, then open this page again.</p>` : "";
  return `
<h1>Single sign-on can't be set up</h1>
<p>${escapeHtml(SSO_REGISTRATION_MESSAGES[reason])}</p>
${signInLink}`;
}

function ssoDoneBody(provider: { providerId: string; domain: string; redirectURI: string }): string {
  return `
<h1>Single sign-on is set up</h1>
<p>Provider <strong>${escapeHtml(provider.providerId)}</strong> is linked to your company for <strong>${escapeHtml(provider.domain)}</strong> email addresses.</p>
<p>Register this redirect URI at your identity provider, if you haven't yet:</p>
<p><code>${escapeHtml(provider.redirectURI || `/api/auth/sso/callback/${provider.providerId}`)}</code></p>
<p>Staff then choose "Sign in with your company" when they connect their AI app.</p>
`;
}

// Serve GET and POST /sso-setup. The admin and their company come from Better Auth's session
// cookie, never from the request's query or form.
export async function ssoSetupPage(request: Request): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
  }

  if (request.method === "GET") {
    const company = await ssoSetupCompany(request);
    if (!company.ok) return invitationPage(SSO_FAILURE_STATUS[company.reason], "Single sign-on", ssoRefusedBody(company.reason));
    return invitationPage(200, "Set up single sign-on", ssoFormBody(company.companyName, {}));
  }

  // The form posts back to this same page. A POST from any other site is refused, as the
  // session cookie alone does not prove the admin meant to change the company's sign-in.
  if (!isSameOriginFormPost(request)) {
    return invitationPage(403, "Not allowed", "<h1>Not allowed</h1><p>Open this page again and submit the form from it.</p>");
  }

  const form = await request.formData().catch(() => new FormData());
  const values: Partial<Record<SsoFieldName, string>> = {};
  for (const f of SSO_FIELDS) {
    const value = form.get(f.name);
    if (typeof value === "string") values[f.name] = value;
  }

  // Every rule is applied in sso.ts; this page only shows what it decided.
  const result = await registerCompanySsoProvider(request, values);
  if (result.ok) return invitationPage(200, "Single sign-on is set up", ssoDoneBody(result.provider));

  // Problems the admin can fix on the form are shown on it again, with what they typed
  // (except the secret). The others get a page of their own.
  if (result.reason === "invalid_input" || result.reason === "provider_id_taken" || result.reason === "discovery_failed") {
    const company = await ssoSetupCompany(request);
    if (company.ok) {
      const labels = (result.fields ?? [])
        .map((name) => SSO_FIELDS.find((f) => f.name === name)?.label)
        .filter((label): label is (typeof SSO_FIELDS)[number]["label"] => label !== undefined);
      const problem =
        escapeHtml(SSO_REGISTRATION_MESSAGES[result.reason]) + (labels.length > 0 ? ` Check: ${escapeHtml(labels.join(", "))}.` : "");
      return invitationPage(SSO_FAILURE_STATUS[result.reason], "Set up single sign-on", ssoFormBody(company.companyName, values, problem));
    }
  }
  return invitationPage(SSO_FAILURE_STATUS[result.reason], "Single sign-on", ssoRefusedBody(result.reason));
}
