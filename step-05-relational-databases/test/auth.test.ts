import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../src/claims";
import { identityFromAuthInfo, resolveIdentity } from "../src/identity";

// The token gate on /mcp, through the real Worker entry point.
function mcpPost(headers: Record<string, string> = {}): Request {
  return new Request("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

const expectedMetadataUrl = `${new URL(env.BETTER_AUTH_URL).origin}/.well-known/oauth-protected-resource/mcp`;

describe("/mcp token gate", () => {
  it("answers 401 with the protected-resource metadata URL when there is no token", async () => {
    const res = await exports.default.fetch(mcpPost());
    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${expectedMetadataUrl}"`);
  });

  it("answers 401 for a token this server didn't sign", async () => {
    const res = await exports.default.fetch(mcpPost({ authorization: "Bearer not-a-real-token" }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate") ?? "").toContain(`resource_metadata="${expectedMetadataUrl}"`);
  });
});

describe("identity from a verified token", () => {
  // These refusals happen before any D1 lookup, so they run without migrations.
  it("refuses a token with no user", async () => {
    expect(await resolveIdentity({ [ORG_CLAIM]: "o1" })).toEqual({ ok: false, reason: "no_user" });
  });

  it("refuses a token with no company claim, even if a tool argument could name one", async () => {
    expect(await resolveIdentity({ sub: "u1", orgId: "o1", organizationId: "o1" })).toEqual({
      ok: false,
      reason: "no_company",
    });
  });
});

describe("identity handed to the MCP server", () => {
  it("fails closed when a request carries no verified identity", () => {
    expect(() => identityFromAuthInfo(undefined)).toThrow();
    expect(() =>
      identityFromAuthInfo({ token: "t", clientId: "c", scopes: [], extra: { identity: { userId: "u" } } }),
    ).toThrow();
  });

  it("reads userId, orgId and role from a verified identity", () => {
    const identity = { userId: "u1", orgId: "o1", role: "admin" as const };
    expect(identityFromAuthInfo({ token: "t", clientId: "c", scopes: [], extra: { identity } })).toEqual(identity);
  });
});
