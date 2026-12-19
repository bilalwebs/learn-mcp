import { env, exports } from "cloudflare:workers";

// HTTP helpers for the cross-tenant suite: a browser with its own cookies, and the token
// helpers the suite uses to read and forge access tokens. Requests go to the real Worker
// (exports.default), the same way Claude, ChatGPT or a person's browser reach it.

export const BASE = new URL(env.BETTER_AUTH_URL).origin;
// The MCP resource every token for this server is issued for (its audience).
export const RESOURCE = `${env.BETTER_AUTH_URL}/mcp`;
// The AI app's redirect URI in the tests. Nothing listens there: the flow stops when it is reached.
export const REDIRECT = "http://127.0.0.1:33418/callback";

export interface SendInit {
  method?: string;
  json?: unknown;
  form?: Record<string, string>;
  headers?: Record<string, string>;
  // Send no cookies and keep none: for token requests and /mcp calls, which use a bearer token.
  noCookies?: boolean;
}

// One person's browser. Cookies are kept per Browser, so two Browsers are two people.
export class Browser {
  readonly jar = new Map<string, string>();

  // The Cookie header this browser would send, for auth.api calls that need a session.
  cookieHeader(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async send(path: string, init: SendInit = {}): Promise<Response> {
    // Real clients always send Host; a Request built in a test doesn't, and /mcp refuses a
    // request without it (DNS-rebinding protection).
    const headers: Record<string, string> = { host: new URL(BASE).host, origin: BASE, accept: "application/json", ...init.headers };
    if (!init.noCookies && this.jar.size) headers.cookie = this.cookieHeader();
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
    if (!init.noCookies) this.keepCookies(res);
    return res;
  }

  private keepCookies(res: Response): void {
    for (const cookie of res.headers.getSetCookie()) {
      const [pair = ""] = cookie.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (/max-age=0/i.test(cookie) || value === "") this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }
}

// A request with no browser behind it (no cookies at all).
export const anonymous = (path: string, init: SendInit = {}) => new Browser().send(path, { ...init, noCookies: true });

// The signed parameters of a page URL, as src/pages.ts sends them back (oauth_query).
export function signedQuery(url: string): string {
  const params = new URL(url, BASE).searchParams;
  const signed = new Set(params.getAll("ba_param"));
  const out = new URLSearchParams();
  for (const [k, v] of params) if (k === "sig" || k === "ba_param" || signed.has(k)) out.append(k, v);
  return out.toString();
}

export const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// The claims of a JWT, read without checking it (the tests check what the server issued).
export function claimsOf(jwt: string): Record<string, unknown> {
  return JSON.parse(atob((jwt.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
}

// The same token with some claims changed and the original signature kept, as an attacker
// who edits a token would make it. The server must refuse it: the signature no longer matches.
export function forgeClaims(jwt: string, changes: Record<string, unknown>): string {
  const [header, , signature] = jwt.split(".");
  const payload = b64url(new TextEncoder().encode(JSON.stringify({ ...claimsOf(jwt), ...changes })));
  return `${header}.${payload}.${signature}`;
}
