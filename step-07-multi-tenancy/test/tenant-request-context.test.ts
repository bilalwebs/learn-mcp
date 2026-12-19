import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ORG_CLAIM } from "../src/claims";
import { serverDepsFromAuthInfo } from "../src/mcp";
import { handleVerifiedMcp } from "../src/mcp-request";
import { createServer } from "../src/server";
import { tenantFromAuthInfo, type TenantContextResult } from "../src/tenant-context";
import type { TenantEnvelope } from "../src/tenant-scope";

// How the request's tenant context flows: /mcp builds it once (handleVerifiedMcp), attaches it
// to the request's AuthInfo, and the server factory and every tool, resource and prompt handler
// read that same object. These tests watch that flow with a stand-in for buildTenantEnvelope,
// so they need no database. The real builder is tested in tenant-context.test.ts.

const ENVELOPE_CLAIMS = { sub: "user-flow", [ORG_CLAIM]: "org-flow" };

// A stand-in for buildTenantEnvelope that counts its calls and records what it was given.
function countingBuild(envelope: TenantEnvelope = Object.freeze({ orgId: "org-flow", userId: "user-flow", role: "member", tier: "enterprise" })) {
  const calls: unknown[][] = [];
  const build = async (...args: [Record<string, unknown>]): Promise<TenantContextResult> => {
    calls.push(args);
    return { ok: true, envelope };
  };
  return { build, calls, envelope };
}

// What each part of the request saw as its tenant context.
interface Seen {
  factory: TenantEnvelope[];
  tool: TenantEnvelope[];
  resource: TenantEnvelope[];
  prompt: TenantEnvelope[];
}

// A handler built like the real one in src/mcp.ts (the same serverDepsFromAuthInfo and
// createServer), with one probe tool, resource and prompt that record the tenant context
// they find in their request context (ctx.http.authInfo).
function probingServe(seen: Seen) {
  const handler = createMcpHandler(
    (ctx) => {
      const deps = serverDepsFromAuthInfo(ctx.authInfo);
      seen.factory.push(deps.tenant);
      const server = createServer(deps);
      server.registerTool(
        "probe_tenant",
        {
          description: "Test probe: reports the tenant context.",
          // Arguments that try to name another company, user, role and tier.
          inputSchema: z.object({ orgId: z.string().optional(), userId: z.string().optional(), role: z.string().optional(), tier: z.string().optional() }),
        },
        async (_args, toolCtx) => {
          const tenant = tenantFromAuthInfo(toolCtx.http?.authInfo);
          seen.tool.push(tenant);
          return { content: [{ type: "text" as const, text: JSON.stringify(tenant) }] };
        },
      );
      server.registerResource("probe_tenant", "probe://tenant", { mimeType: "application/json" }, async (uri, resourceCtx) => {
        const tenant = tenantFromAuthInfo(resourceCtx.http?.authInfo);
        seen.resource.push(tenant);
        return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(tenant) }] };
      });
      server.registerPrompt("probe_tenant", { description: "Test probe: reports the tenant context." }, (promptCtx) => {
        const tenant = tenantFromAuthInfo(promptCtx.http?.authInfo);
        seen.prompt.push(tenant);
        return { messages: [{ role: "user" as const, content: { type: "text" as const, text: JSON.stringify(tenant) } }] };
      });
      return server;
    },
    { route: "/mcp" },
  );
  return (request: Request, authInfo: AuthInfo) => handler.fetch(request, { authInfo });
}

// A real MCP request for the 2026-07-28 spec, as in test/helpers.ts.
function mcpRequest(method: string, params: Record<string, unknown>, name?: string): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (name) headers["mcp-name"] = name;
  return new Request("http://example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
        },
      },
    }),
  });
}

const newSeen = (): Seen => ({ factory: [], tool: [], resource: [], prompt: [] });

describe("the tenant context through one request", () => {
  it("is built once per request, and the factory and the tool get that same object", async () => {
    const { build, calls, envelope } = countingBuild();
    const seen = newSeen();
    const res = await handleVerifiedMcp(mcpRequest("tools/call", { name: "probe_tenant", arguments: {} }, "probe_tenant"), ENVELOPE_CLAIMS, build, probingServe(seen));
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(seen.factory).toHaveLength(1);
    expect(seen.tool).toHaveLength(1);
    // The very same object, not an equal copy.
    expect(seen.factory[0]).toBe(envelope);
    expect(seen.tool[0]).toBe(envelope);
  });

  it("gives a resource handler the same object", async () => {
    const { build, calls, envelope } = countingBuild();
    const seen = newSeen();
    const res = await handleVerifiedMcp(mcpRequest("resources/read", { uri: "probe://tenant" }, "probe://tenant"), ENVELOPE_CLAIMS, build, probingServe(seen));
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(seen.resource).toHaveLength(1);
    expect(seen.resource[0]).toBe(envelope);
    expect(seen.factory[0]).toBe(envelope);
  });

  it("gives a prompt handler the same object", async () => {
    const { build, calls, envelope } = countingBuild();
    const seen = newSeen();
    const res = await handleVerifiedMcp(mcpRequest("prompts/get", { name: "probe_tenant" }, "probe_tenant"), ENVELOPE_CLAIMS, build, probingServe(seen));
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(seen.prompt).toHaveLength(1);
    expect(seen.prompt[0]).toBe(envelope);
    expect(seen.factory[0]).toBe(envelope);
  });

  it("builds a fresh context for each request, once each", async () => {
    const { build, calls } = countingBuild();
    const seen = newSeen();
    const serve = probingServe(seen);
    await handleVerifiedMcp(mcpRequest("tools/call", { name: "probe_tenant", arguments: {} }, "probe_tenant"), ENVELOPE_CLAIMS, build, serve);
    await handleVerifiedMcp(mcpRequest("tools/list", {}), ENVELOPE_CLAIMS, build, serve);
    expect(calls).toHaveLength(2);
  });

  it("cannot be changed later in the request", async () => {
    const { build, envelope } = countingBuild();
    const seen = newSeen();
    await handleVerifiedMcp(mcpRequest("tools/call", { name: "probe_tenant", arguments: {} }, "probe_tenant"), ENVELOPE_CLAIMS, build, probingServe(seen));
    const tenant = seen.tool[0]!;
    expect(Object.isFrozen(tenant)).toBe(true);
    expect(() => {
      (tenant as { orgId: string }).orgId = "org-other";
    }).toThrow();
    expect(tenant.orgId).toBe(envelope.orgId);
  });
});

describe("no value comes from client or tool input", () => {
  it("builds the context from the verified token's claims only, never from the request", async () => {
    const { build, calls } = countingBuild();
    await handleVerifiedMcp(mcpRequest("tools/list", {}), ENVELOPE_CLAIMS, build, probingServe(newSeen()));
    // The builder is given the claims and nothing else: not the request, not its body or headers.
    expect(calls).toEqual([[ENVELOPE_CLAIMS]]);
  });

  it("ignores tool arguments that name another company, user, role or tier", async () => {
    const { build, envelope } = countingBuild();
    const seen = newSeen();
    const res = await handleVerifiedMcp(
      mcpRequest("tools/call", { name: "probe_tenant", arguments: { orgId: "org-other", userId: "user-other", role: "admin", tier: "shared" } }, "probe_tenant"),
      ENVELOPE_CLAIMS,
      build,
      probingServe(seen),
    );
    expect(res.status).toBe(200);
    expect(seen.tool[0]).toBe(envelope);
    expect(seen.tool[0]).toEqual({ orgId: "org-flow", userId: "user-flow", role: "member", tier: "enterprise" });
  });

  it("ignores a request _meta or header that names another company", async () => {
    const { build, envelope } = countingBuild();
    const seen = newSeen();
    const request = mcpRequest("tools/call", { name: "probe_tenant", arguments: {}, orgId: "org-other", tenant: { orgId: "org-other" } }, "probe_tenant");
    request.headers.set("x-org-id", "org-other");
    await handleVerifiedMcp(request, ENVELOPE_CLAIMS, build, probingServe(seen));
    expect(seen.tool[0]).toBe(envelope);
  });

  it("refuses with a 403, and serves nothing, when the context cannot be built", async () => {
    let served = false;
    const refused = async (): Promise<TenantContextResult> => ({ ok: false, reason: "not_a_member" });
    const res = await handleVerifiedMcp(mcpRequest("tools/list", {}), ENVELOPE_CLAIMS, refused, async () => {
      served = true;
      return new Response("served");
    });
    expect(res.status).toBe(403);
    expect(served).toBe(false);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/no longer a member/);
  });

  it("refuses a malformed company in the token with the real builder, before any database read", async () => {
    let served = false;
    const res = await handleVerifiedMcp(mcpRequest("tools/list", {}), { sub: "user-flow", [ORG_CLAIM]: "org-flow:user:x" }, undefined, async () => {
      served = true;
      return new Response("served");
    });
    expect(res.status).toBe(403);
    expect(served).toBe(false);
  });

  it("refuses to build a server for a request that carries no tenant context", () => {
    const identity = { userId: "user-flow", orgId: "org-flow", role: "member" as const };
    expect(() => serverDepsFromAuthInfo({ token: "t", clientId: "c", scopes: [], extra: { identity } })).toThrow(/tenant context/);
  });

  it("refuses a tenant context that names a different caller from the verified identity", () => {
    const identity = { userId: "user-flow", orgId: "org-flow", role: "member" as const };
    const tenant = Object.freeze({ ...identity, orgId: "org-other", tier: "shared" as const });
    expect(() => serverDepsFromAuthInfo({ token: "t", clientId: "c", scopes: [], extra: { identity, tenant } })).toThrow(/different callers/);
  });

  it("refuses a tenant context that is not frozen, so a copy made outside /mcp is not accepted", () => {
    const identity = { userId: "user-flow", orgId: "org-flow", role: "member" as const };
    const tenant = { ...identity, tier: "shared" as const };
    expect(() => serverDepsFromAuthInfo({ token: "t", clientId: "c", scopes: [], extra: { identity, tenant } })).toThrow(/tenant context/);
  });
});
