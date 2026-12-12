import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SCHEMA_URI } from "./resources";

// One prompt: "explore_sales". A prompt is chosen by the user (for example from a slash
// menu) and only returns messages. It has no side effects and reads no data itself: the
// messages tell the model which sales tools and resource to use.
const FOCUS_VALUES = ["revenue", "customers", "products"] as const;

const FOCUS_QUESTIONS: Record<(typeof FOCUS_VALUES)[number], string> = {
  revenue: "monthly_revenue, revenue_by_category and average_order_value",
  customers: "best_customers, orders_per_customer and revenue_by_city",
  products: "top_products, slowest_products and price_changes",
};

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "explore_sales",
    {
      title: "Explore my sales",
      description:
        "Walks through my company's sales data: explains the database design, then answers a few questions about revenue, customers or products.",
      argsSchema: z.object({
        focus: z
          .enum(FOCUS_VALUES, { error: `focus must be one of: ${FOCUS_VALUES.join(", ")}. Leave it out for an overview.` })
          .optional()
          .describe("What to look at: revenue, customers or products. Leave it out for a short overview of all three."),
      }),
    },
    ({ focus }) => {
      const questions = focus
        ? `Then answer these with answer_business_question: ${FOCUS_QUESTIONS[focus]}.`
        : "Then answer monthly_revenue, best_customers and top_products with answer_business_question.";
      const text = [
        focus ? `Please explore my company's sales data, focusing on ${focus}.` : "Please give me an overview of my company's sales data.",
        "",
        "How to do it:",
        `- First read the ${SCHEMA_URI} resource, or call the describe_schema tool, and explain the database design in a few sentences.`,
        `- ${questions}`,
        "- Finish with two or three plain sentences on what stands out.",
        "",
        "Use only what the tools return. If a tool returns no rows, say so and stop. Do not guess numbers, and do not make up questions the tools cannot answer. These tools only read: nothing is changed.",
      ].join("\n");
      return {
        description: focus ? `Sales overview: ${focus}` : "Sales overview",
        messages: [{ role: "user" as const, content: { type: "text" as const, text } }],
      };
    },
  );
}
