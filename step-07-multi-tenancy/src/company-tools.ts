import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { auth } from "./auth";
import { describeDbError } from "./db/tenant";
import { createInvitation, removeMember, type CreateInvitationResult, type RemoveMemberResult } from "./invitations";
import { getCompanySettings, updateCompanySettings, type CompanySettings } from "./settings";
import type { TenantEnvelope } from "./tenant-scope";

// The company tools (README build step 5). Like every tool on this server, none of them
// takes a company, user, role or tier as input: the company and the caller's current role
// come from the request's tenant context (`tenant`), which /mcp built once from the verified
// token and the databases (src/mcp-request.ts).
//
// Not registered yet: nothing calls registerCompanyTools until server.ts does.

// Hosts use these to decide when to ask before running a tool.
const readTool = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
// Saving the same settings twice leaves them the same, so the update is idempotent.
const settingsWriteTool = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
// An invitation adds a pending entry; inviting twice makes two, so it is not idempotent.
const inviteTool = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
// Removing a member takes away their access, so hosts should ask before running it.
const removeTool = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;

// A tool never throws at the model. It returns an `isError` result whose text says what
// went wrong and what to try next. Raw error messages go to the logs only.
function errorResult(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

async function guarded<T>(tool: string, failure: string, run: () => Promise<T>): Promise<T | ReturnType<typeof errorResult>> {
  try {
    return await run();
  } catch (err) {
    console.error(`${tool} failed: ${describeDbError(err)}`);
    return errorResult(failure);
  }
}

// Checked on every call, from the role in the tenant context (re-read from D1 for this
// request): hiding a tool from members would not stop a direct call.
function adminOnly(tool: string, tenant: TenantEnvelope) {
  if (tenant.role === "admin") return null;
  return errorResult(
    `403 Forbidden: ${tool} is only for company admins. Your role in this company is ${tenant.role}. ` +
      "Ask an admin of your company to do this.",
  );
}

// A person is named by their email address, never by an internal user ID.
const emailSchema = z
  .string({ error: "email must be an email address." })
  .trim()
  .toLowerCase()
  .pipe(z.email({ error: "email must be an email address, for example ana@example.com." }))
  .refine((e) => e.length <= 254, { error: "email is too long." });

const settingsOutput = z.object({
  currency: z.string().describe("ISO 4217 currency code, for example USD."),
  fiscalYearStart: z.number().int().describe("The month the fiscal year starts: 1 = January ... 12 = December."),
  salesThreshold: z.number().describe("The company's sales threshold, in its currency."),
});

// What the model is told when invitations.ts refuses, with what to do next. not_admin is
// normally caught by adminOnly first; it stays here because the data layer checks it too.
const INVITE_REFUSALS: Record<Extract<CreateInvitationResult, { ok: false }>["reason"], string> = {
  not_admin: "403 Forbidden: invite_member is only for company admins.",
  invalid_email: "email must be an email address, for example ana@example.com.",
  invalid_role: "That role cannot be invited. Invitations are for the member or admin role.",
  already_member: "That person is already a member of this company. Nothing was changed.",
  already_invited: "That person already has an open invitation to this company. Ask them to accept it.",
};
const REMOVE_REFUSALS: Record<Extract<RemoveMemberResult, { ok: false }>["reason"], string> = {
  not_admin: "403 Forbidden: remove_member is only for company admins.",
  invalid_email: "email must be an email address, for example ana@example.com.",
  not_found: "No member of this company has that email address. Check it with list_company_members.",
  cannot_remove_self: "You cannot remove yourself. Ask another admin of this company to do it.",
  last_admin: "That person is the company's only admin, so removing them would leave nobody able to manage it. Make someone else an admin first.",
};

function settingsText(s: CompanySettings): string {
  return `Currency ${s.currency}, fiscal year starts in month ${s.fiscalYearStart}, sales threshold ${s.salesThreshold}.`;
}

export function registerCompanyTools(server: McpServer, tenant: TenantEnvelope): void {
  // ---- list_my_companies ----
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists the companies the signed-in user belongs to, with their role in each, and marks the one this connection " +
        "works in. Use it when the user asks which companies they can work in, or wants to work in another company. " +
        "It cannot switch company: a connection always works in the company chosen when the user connected. To work in " +
        "another company, the user disconnects this app and connects again, choosing that company.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(
          z.object({
            name: z.string(),
            role: z.string().describe("The user's role in that company: admin or member."),
            current: z.boolean().describe("True for the company this connection works in."),
          }),
        ),
        count: z.number().int(),
      }),
      annotations: readTool,
    },
    async () =>
      guarded("list_my_companies", "Your companies could not be listed. This call only reads, so nothing was changed. Try again in a minute.", async () => {
        // Read through Better Auth's own database adapter, as members.ts does. Only the
        // caller's own memberships: the user comes from the tenant context.
        const { adapter } = await auth.$context;
        const memberships = await adapter.findMany<{ organizationId: string; role: string }>({
          model: "member",
          where: [{ field: "userId", value: tenant.userId }],
        });
        const orgs =
          memberships.length === 0
            ? []
            : await adapter.findMany<{ id: string; name: string }>({
                model: "organization",
                where: [{ field: "id", value: memberships.map((m) => m.organizationId), operator: "in" }],
              });
        const nameById = new Map(orgs.map((o) => [o.id, o.name]));
        const companies = memberships.map((m) => ({
          name: nameById.get(m.organizationId) ?? "",
          role: m.role,
          current: m.organizationId === tenant.orgId,
        }));
        const lines = companies.map((c) => `${c.name} (${c.role})${c.current ? "  <- this connection" : ""}`);
        const text =
          `You belong to ${companies.length} compan${companies.length === 1 ? "y" : "ies"}:\n${lines.join("\n")}\n` +
          "To work in another company, disconnect this app and connect again, choosing that company.";
        return { content: [{ type: "text" as const, text }], structuredContent: { companies, count: companies.length } };
      }),
  );

  // ---- get_company_settings ----
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Shows the signed-in user's company settings: its currency, the month its fiscal year starts and its sales " +
        "threshold. A company that never changed them gets the defaults (USD, January, 0). Any member may read them.",
      inputSchema: z.object({}),
      outputSchema: settingsOutput,
      annotations: readTool,
    },
    async () =>
      guarded("get_company_settings", "The company settings could not be read. This call only reads, so nothing was changed. Try again in a minute.", async () => {
        const settings = await getCompanySettings({ orgId: tenant.orgId });
        return { content: [{ type: "text" as const, text: settingsText(settings) }], structuredContent: { ...settings } };
      }),
  );

  // ---- update_company_settings ----
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Changes one or more of the signed-in user's company settings: currency (three uppercase letters, for example USD " +
        "or PKR), fiscalYearStart (the month the fiscal year starts, 1 to 12) and salesThreshold (0 or more). Settings left " +
        "out keep their current values. Only company admins may change them. Confirm the new values with the user first.",
      inputSchema: z.object({
        currency: z
          .string({ error: "currency must be three uppercase letters, for example USD or PKR." })
          .regex(/^[A-Z]{3}$/, { error: "currency must be three uppercase letters, for example USD or PKR." })
          .optional()
          .describe("ISO 4217 currency code, three uppercase letters."),
        fiscalYearStart: z
          .number({ error: "fiscalYearStart must be a whole month number from 1 to 12." })
          .int({ error: "fiscalYearStart must be a whole month number from 1 to 12." })
          .min(1, { error: "fiscalYearStart must be a month from 1 to 12." })
          .max(12, { error: "fiscalYearStart must be a month from 1 to 12." })
          .optional()
          .describe("The month the fiscal year starts: 1 = January ... 12 = December."),
        salesThreshold: z
          .number({ error: "salesThreshold must be a number of 0 or more." })
          .min(0, { error: "salesThreshold must be 0 or more." })
          .max(1_000_000_000_000, { error: "salesThreshold is too large." })
          .optional()
          .describe("The company's sales threshold, in its currency."),
      }),
      outputSchema: settingsOutput,
      annotations: settingsWriteTool,
    },
    async ({ currency, fiscalYearStart, salesThreshold }) => {
      const refused = adminOnly("update_company_settings", tenant);
      if (refused) return refused;
      const changes = {
        ...(currency !== undefined && { currency }),
        ...(fiscalYearStart !== undefined && { fiscalYearStart }),
        ...(salesThreshold !== undefined && { salesThreshold }),
      };
      if (Object.keys(changes).length === 0) {
        return errorResult("Give at least one setting to change: currency, fiscalYearStart or salesThreshold.");
      }
      return guarded(
        "update_company_settings",
        "The settings could not be saved, so they were not changed. Try again in a minute, then read them with get_company_settings.",
        async () => {
          const settings = await updateCompanySettings({ orgId: tenant.orgId }, changes);
          return { content: [{ type: "text" as const, text: `Saved. ${settingsText(settings)}` }], structuredContent: { ...settings } };
        },
      );
    },
  );

  // ---- invite_member ----
  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invites a person, by email address, to join the signed-in user's company as a member. They accept on this " +
        "server's sign-in page, signed in with that same email address. Only company admins may invite.",
      inputSchema: z.object({
        email: emailSchema.describe("The email address of the person to invite."),
      }),
      annotations: inviteTool,
    },
    async ({ email }) => {
      const refused = adminOnly("invite_member", tenant);
      if (refused) return refused;
      return guarded(
        "invite_member",
        "The invitation could not be saved. Nothing was sent. Try again in a minute.",
        async () => {
          // The input has no role, so this tool invites members. The company is the caller's own.
          const result = await createInvitation(tenant, email, "member");
          if (!result.ok) return errorResult(INVITE_REFUSALS[result.reason]);
          const { invitation } = result;
          const text =
            `Invited ${invitation.email} to join this company as a ${invitation.role}. ` +
            `The invitation is valid until ${invitation.expiresAt}. This server sends no email: tell them to sign in ` +
            "to this server with that same email address and accept the invitation there.";
          return { content: [{ type: "text" as const, text }] };
        },
      );
    },
  );

  // ---- remove_member ----
  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Removes a person, by email address, from the signed-in user's company. They lose access on their next request. " +
        "Only company admins may remove members. Confirm with the user before removing anyone.",
      inputSchema: z.object({
        email: emailSchema.describe("The email address of the member to remove."),
      }),
      annotations: removeTool,
    },
    async ({ email }) => {
      const refused = adminOnly("remove_member", tenant);
      if (refused) return refused;
      return guarded(
        "remove_member",
        "The member could not be removed, so nothing was changed. Try again in a minute, then check with list_company_members.",
        async () => {
          const result = await removeMember(tenant, email);
          if (!result.ok) return errorResult(REMOVE_REFUSALS[result.reason]);
          const text = `Removed ${result.email} from this company. They lose access to it on their next request.`;
          return { content: [{ type: "text" as const, text }] };
        },
      );
    },
  );
}
