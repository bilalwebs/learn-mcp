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
async function choose(organizationId) {
  show("");
  try {
    const data = await post("/organization/set-active", { organizationId });
    if (data && data.redirect && typeof data.url === "string") return follow(data);
    follow(await post("/oauth2/continue", { postLogin: true }), "Company chosen. You can close this tab.");
  } catch (error) {
    show(error.message);
  }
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
    for (const org of orgs) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = org.name;
      button.addEventListener("click", () => choose(org.id));
      const item = document.createElement("li");
      item.appendChild(button);
      list.appendChild(item);
    }
  } catch (error) {
    show(error.message);
  }
})();
`;

const SELECT_COMPANY_BODY = `
<h1>Choose a company</h1>
<p>The AI app will work with this company's notes until you disconnect it.</p>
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
      // the URL to other sites as a referrer.
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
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
