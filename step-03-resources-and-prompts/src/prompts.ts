import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// One prompt: "summarize my notes". A prompt is chosen by the user (for example from a
// slash menu) and only returns messages. It has no side effects and reads no notes
// itself: the messages tell the model which notes tools and resources to use.

const TAG_MAX = 30;

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description:
        "Asks for a short summary of the saved notes, optionally only the notes about one topic.",
      argsSchema: z.object({
        tag: z
          .string({ error: "tag must be text: a topic word such as 'acme'." })
          .trim()
          .min(1, "tag cannot be empty. Leave it out to summarize all notes.")
          .max(TAG_MAX, `tag is too long (maximum ${TAG_MAX} characters). Use one short topic word.`)
          .regex(/^[^\r\n]+$/, "tag must be a single line. Use one short topic word.")
          .optional()
          .describe(
            "A topic word, for example 'acme'. Notes have no tags: it is matched against each " +
              "note's title and text. Leave it out to summarize all notes.",
          ),
      }),
    },
    ({ tag }) => {
      const scope = tag
        ? `Only include notes about the topic "${tag}". Notes have no tags, so judge by each note's title and text. ` +
          `If no note is about "${tag}", say so and stop.`
        : "Include all of the saved notes.";

      const text = [
        tag ? `Please summarize my saved notes about "${tag}".` : "Please summarize my saved notes.",
        "",
        "How to find the notes:",
        "- Call the list_notes tool to see the saved notes. If the result says more exist, call it again with the nextCursor.",
        "- Call the get_note tool with a note's id to read its full text. list_notes shows titles only.",
        "- If I have attached notes to this chat as note:// resources, read those too.",
        "",
        scope,
        "If there are no saved notes, say so and stop.",
        "",
        "Write the summary like this:",
        "1. One line per note: its title and created date.",
        "2. Then two or three sentences on the main themes and any follow-ups the notes mention.",
        "Use only what the notes say. Do not invent details, and do not change or delete any notes.",
      ].join("\n");

      return {
        description: tag ? `Summary of notes about "${tag}"` : "Summary of all saved notes",
        messages: [{ role: "user" as const, content: { type: "text" as const, text } }],
      };
    },
  );
}
