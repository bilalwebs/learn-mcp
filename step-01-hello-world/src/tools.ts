import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Both tools only read or compute. They change nothing, call no outside service
// and keep nothing between calls, so they carry the same read-only annotations.
const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export function registerGreet(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Returns a friendly greeting for one person, addressed by the name given. " +
        "Use it only to greet someone. It does not look up people and cannot tell the time; " +
        "use get_time for the time.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The name of the person to greet, for example 'Bilal'. 1 to 100 characters."),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The greeting text."),
      }),
      annotations: readOnly,
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom.` };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );
}

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time in one timezone. " +
        "The timezone is optional and defaults to UTC. " +
        "It does not greet anyone; use greet for greetings.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "An IANA timezone name, for example 'Asia/Karachi' or 'America/New_York'. " +
              "Defaults to 'UTC' when left out.",
          ),
      }),
      outputSchema: z.object({
        timezone: z.string().describe("The timezone that was used."),
        iso: z.string().describe("The current moment as an ISO 8601 UTC timestamp."),
        local: z.string().describe("The current date and time written for that timezone."),
      }),
      annotations: readOnly,
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date(); // read per call, never stored at module level

      let local: string;
      try {
        local = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // Intl throws a RangeError for a name it does not know.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `'${zone}' is not a valid IANA timezone. Use a name such as 'Asia/Karachi' or 'UTC'.`,
            },
          ],
        };
      }

      const output = { timezone: zone, iso: now.toISOString(), local };
      return {
        content: [{ type: "text", text: `${local} (${zone})` }],
        structuredContent: output,
      };
    },
  );
}
