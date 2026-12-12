import type { McpServer } from "@modelcontextprotocol/server";
import { COMPARISON_IDS, QUESTIONS, QUESTION_IDS } from "./sales-queries";

// The sales database design as one MCP resource, sales://schema.
//
// Resources are read, not called: the app or user attaches this one to a chat so the
// model knows the design before it calls a tool. It is the same for every company, so
// it holds no company data and reads nothing from the database. For a company's own
// row counts and exact columns, the model calls the describe_schema tool.
export const SCHEMA_URI = "sales://schema";
const MARKDOWN = "text/markdown";

export const SCHEMA_DOC = `# Sales database design

The sales data is in Postgres (Neon), in tables that are in third normal form (3NF): each fact is stored once, in the table about the thing it describes. Every table has an \`org_id\` column, the company that owns the row. It is part of every primary key and every foreign key, and the tools only ever read the signed-in user's company.

## Tables

| Table | One row per | Key | Points to |
|---|---|---|---|
| customers | customer | (org_id, customer_id) | |
| categories | product category | (org_id, category_id) | |
| products | product | (org_id, product_id) | categories |
| orders | order | (org_id, order_id) | customers |
| order_items | order line | (org_id, order_id, line_no) | orders, products |

\`staging.flat_sales\` is the original spreadsheet: one row per order line with the customer's and product's details repeated on every row. It is kept only for comparison.

## Things worth knowing

- **Revenue** is \`quantity * unit_price\` on \`order_items\`. \`unit_price\` is the price paid at the time of sale. It is a copy on purpose, so a later change to \`products.catalog_price\` does not rewrite old orders.
- **A customer has one city** and a product one category. In the spreadsheet they were repeated on every row and sometimes disagreed.
- Keys include \`org_id\`, so no row can point at another company's row.

## Tools

- \`describe_schema\`: the live tables, columns, keys and your company's row counts.
- \`answer_business_question\`: one of ten named questions, with an optional \`limit\`: ${QUESTION_IDS.map((id) => `\`${id}\``).join(", ")}.
- \`compare_designs\`: runs a question on the spreadsheet and on the normalized tables and explains the difference: ${COMPARISON_IDS.map((id) => `\`${id}\``).join(", ")}.

All three only read. None accepts SQL.

## The ten questions

${QUESTION_IDS.map((id) => `- \`${id}\`: ${QUESTIONS[id].description}`).join("\n")}
`;

export function registerSalesResources(server: McpServer): void {
  server.registerResource(
    "sales-schema",
    SCHEMA_URI,
    {
      title: "Sales database design",
      description:
        "How the sales database is organized: its tables and keys, what revenue means, and which tools answer which questions. " +
        "Read it before asking sales questions.",
      mimeType: MARKDOWN,
      // The same text for everyone and it changes only when the server is deployed.
      cacheHint: { ttlMs: 300_000, cacheScope: "public" },
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: MARKDOWN, text: SCHEMA_DOC }],
    }),
  );
}
