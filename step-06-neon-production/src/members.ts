import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { auth } from "./auth";
import type { Identity } from "./identity";

// The admin-only tool. The company is always the caller's current one (identity.orgId,
// from the verified token), and the role is the one /mcp re-read from the D1 member
// table for this request. The tool takes no arguments, so no company or user can be
// named by the model.

export function registerMemberTools(server: McpServer, identity: Identity): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the members of the signed-in user's current company, with each member's name, " +
        "email and role (admin or member). Only company admins can use it; for anyone else it " +
        "returns a 403 error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string(),
            email: z.string(),
            role: z.string().describe("The member's role in this company: admin or member."),
            joinedAt: z.string().describe("When they joined the company (ISO 8601, UTC)."),
          }),
        ),
        count: z.number().int().describe("How many members are listed."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      // Checked on every call: hiding the tool from members would not stop a direct call.
      if (identity.role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text:
                "403 Forbidden: list_company_members is only for company admins. " +
                `Your role in this company is ${identity.role}. ` +
                "Ask an admin of your company if you need the member list.",
            },
          ],
        };
      }

      // Read through Better Auth's own database adapter, as identity.ts does, so the
      // table and column names always match Better Auth's schema. The company's
      // member rows, then their user records.
      const { adapter } = await auth.$context;
      const members = await adapter.findMany<{ userId: string; role: string; createdAt: Date }>({
        model: "member",
        where: [{ field: "organizationId", value: identity.orgId }],
      });
      const users = await adapter.findMany<{ id: string; name: string; email: string }>({
        model: "user",
        where: [{ field: "id", value: members.map((m) => m.userId), operator: "in" }],
      });
      const userById = new Map(users.map((u) => [u.id, u]));

      const output = {
        members: members.map((m) => ({
          userId: m.userId,
          name: userById.get(m.userId)?.name ?? "",
          email: userById.get(m.userId)?.email ?? "",
          role: m.role,
          joinedAt: new Date(m.createdAt).toISOString(),
        })),
        count: members.length,
      };
      const lines = output.members.map((m) => `${m.name} <${m.email}>  ${m.role}`);
      return {
        content: [{ type: "text" as const, text: `${output.count} member(s):\n${lines.join("\n")}` }],
        structuredContent: output,
      };
    },
  );
}
