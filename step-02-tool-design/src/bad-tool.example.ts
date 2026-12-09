// A DELIBERATELY BAD tool, kept only so we can compare it with the good `create_note`
// (see TOOL-DESIGN-COMPARISON.md).
//
// DO NOT REGISTER THIS. Nothing imports registerBadNoteTool, so it is not in the
// Worker bundle and never reaches the deployed server. A test checks that.
//
// Every flaw below is on purpose:
//   - vague name:       "note" is a noun with no verb, and sounds like all four real tools
//   - no title or description: the model has only the name to go on
//   - loose schema:     one free-text string, no limits, no field descriptions
//   - no annotations:   a host cannot tell whether this reads, writes or deletes
//   - thin result:      "ok" with no id and no structured content
//   - no error handling: any failure surfaces as a raw exception message

import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createNote } from "./notes";

// Exported only so a test can show how much junk this schema accepts.
export const badNoteInputSchema = z.object({ input: z.string() });

export function registerBadNoteTool(server: McpServer): void {
  server.registerTool(
    "note",
    {
      inputSchema: badNoteInputSchema,
    },
    async ({ input }) => {
      await createNote(env.NOTES, { title: "untitled", body: input });
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
