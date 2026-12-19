import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { vi } from "vitest";

// A fake company identity provider (OIDC) for the SSO tests, so they need no real Okta or
// Entra account and no network.
//
// The SSO plugin reaches an identity provider with fetch(): the discovery document at
// registration, then the token endpoint and the signing keys (JWKS) at each sign-in. The tests
// run in the same runtime as the Worker, so install() puts a stand-in in front of fetch that
// answers for the fake provider's address and passes every other request through. What the
// plugin sees is a real OIDC provider: discovery, an authorization endpoint (the tests play
// the browser), a token endpoint, and an ID token signed with a key published at the JWKS URL.

export interface FakeIdpUser {
  // The provider's stable ID for the person (the OIDC "sub").
  sub: string;
  email: string;
  name: string;
}

export interface FakeIdp {
  issuer: string;
  clientId: string;
  clientSecret: string;
  // Every request the plugin made to the provider, as "METHOD /path", for assertions.
  requests: string[];
  install(): void;
  uninstall(): void;
  // The browser's trip to the provider: given the authorization URL the server returned, sign
  // the person in and return the URL the provider sends the browser back to (with a code).
  authorize(authorizationUrl: string, user: FakeIdpUser): string;
}

const KEY_ID = "fake-idp-key";

export async function createFakeIdp(issuer: string, options: { clientId?: string; clientSecret?: string } = {}): Promise<FakeIdp> {
  const clientId = options.clientId ?? "fake-idp-client";
  const clientSecret = options.clientSecret ?? "fake-idp-secret";
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: KEY_ID, alg: "RS256", use: "sig" };
  const prefix = new URL(issuer).pathname.replace(/\/$/, "");
  // Codes handed out by authorize(), waiting to be exchanged at the token endpoint once.
  const pending = new Map<string, { user: FakeIdpUser; redirectUri: string }>();
  const requests: string[] = [];

  async function handle(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname.slice(prefix.length);
    requests.push(`${request.method} ${path}`);

    if (request.method === "GET" && path === "/.well-known/openid-configuration") {
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
        scopes_supported: ["openid", "email", "profile"],
        claims_supported: ["sub", "email", "email_verified", "name"],
      });
    }

    if (request.method === "GET" && path === "/jwks") return Response.json({ keys: [jwk] });

    if (request.method === "POST" && path === "/token") {
      const form = new URLSearchParams(await request.text());
      const code = form.get("code") ?? "";
      const grant = pending.get(code);
      if (form.get("grant_type") !== "authorization_code" || !grant || form.get("redirect_uri") !== grant.redirectUri) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      pending.delete(code); // a code works once
      const idToken = await new SignJWT({ email: grant.user.email, email_verified: false, name: grant.user.name })
        .setProtectedHeader({ alg: "RS256", kid: KEY_ID })
        .setIssuer(issuer)
        .setAudience(clientId)
        .setSubject(grant.user.sub)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
      return Response.json({ access_token: crypto.randomUUID(), token_type: "Bearer", expires_in: 300, id_token: idToken, scope: "openid email profile" });
    }

    return new Response("Not found", { status: 404 });
  }

  let spy: { mockRestore(): void } | undefined;

  return {
    issuer,
    clientId,
    clientSecret,
    requests,
    install() {
      if (spy) return;
      const original = globalThis.fetch;
      spy = vi.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === issuer || url.startsWith(`${issuer}/`)) return handle(new Request(input, init));
        return original.call(globalThis, input, init);
      }) as typeof fetch);
    },
    uninstall() {
      spy?.mockRestore();
      spy = undefined;
    },
    authorize(authorizationUrl, user) {
      const url = new URL(authorizationUrl);
      if (`${url.origin}${url.pathname}` !== `${issuer}/authorize`) throw new Error(`Not this provider's authorization URL: ${url.origin}${url.pathname}`);
      if (url.searchParams.get("client_id") !== clientId) throw new Error("The authorization request names another client_id.");
      const redirectUri = url.searchParams.get("redirect_uri");
      const state = url.searchParams.get("state");
      if (!redirectUri || !state) throw new Error("The authorization request has no redirect_uri or state.");
      const code = crypto.randomUUID();
      pending.set(code, { user, redirectUri });
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      back.searchParams.set("state", state);
      return back.toString();
    },
  };
}
