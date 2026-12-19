import { toAuthInfo } from "./identity";
import { serveMcp } from "./mcp";
import { attachTenant, buildTenantEnvelope, type TenantContextResult, type TenantRefusal } from "./tenant-context";

// What a caller with a valid token but no usable tenant context is told. These are 403s:
// the token is real, but it doesn't give access to a company on this server.
const REFUSALS: Record<TenantRefusal, string> = {
  no_user: "This sign-in has no user. Disconnect the app and connect again.",
  no_company: "This sign-in has no company. Disconnect the app and connect again to choose one.",
  not_a_member: "You are no longer a member of the company you connected with. Ask its admin, or connect again with another company.",
  unknown_role: "Your role in this company isn't one this server knows. Ask the company's admin to set it to member or admin.",
  invalid_user: "This sign-in names a user this server can't use. Disconnect the app and connect again.",
  invalid_company: "This sign-in names a company this server can't use. Disconnect the app and connect again to choose one.",
};

function refuse(reason: TenantRefusal): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message: REFUSALS[reason] }, id: null },
    { status: 403 },
  );
}

// One /mcp request whose token requireMcpAuth (src/index.ts) has already verified. This is the
// one place the request's tenant context is built: buildTenantEnvelope runs exactly once, from
// the token's claims and the databases (never from the request body), and the same frozen
// object is then attached to the request's AuthInfo. The MCP server factory (src/mcp.ts) and
// every tool, resource and prompt handler (ctx.http.authInfo) read it from there.
//
// `build` and `serve` are the real functions unless a test replaces them to watch the flow.
export async function handleVerifiedMcp(
  request: Request,
  claims: Record<string, unknown>,
  build: (claims: Record<string, unknown>) => Promise<TenantContextResult> = (c) => buildTenantEnvelope(c),
  serve: typeof serveMcp = serveMcp,
): Promise<Response> {
  const result = await build(claims);
  if (!result.ok) return refuse(result.reason);
  const { orgId, userId, role } = result.envelope;
  return serve(request, attachTenant(toAuthInfo(request, claims, { orgId, userId, role }), result.envelope));
}
