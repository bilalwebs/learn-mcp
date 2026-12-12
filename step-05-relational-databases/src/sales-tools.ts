import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "./identity";
import {
  COLUMNS_SQL,
  COMPARISONS,
  COMPARISON_IDS,
  CONSTRAINTS_SQL,
  LIMIT_DEFAULT,
  LIMIT_MAX,
  QUESTIONS,
  QUESTION_IDS,
  SCHEMA_TABLES,
  SCHEMA_TABLE_IDS,
  query,
  readOnly,
  type Row,
} from "./sales-queries";

// The three sales tools. They are read-only and none of them takes SQL, a table name
// as free text, a company or a user. What the model can choose is an enum value and,
// for some questions, a row limit. The company is always identity.orgId, which
// /mcp took from the verified token and re-checked against the member table.

// Hosts use these to decide when to ask before running a tool. All three only read.
const readTool = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

// A tool never throws at the model. It returns an `isError` result whose text says what
// went wrong and what to try next. Raw database messages go to the logs only: they can
// name tables, columns or hosts.
function errorResult(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

async function guarded<T>(tool: string, run: () => Promise<T>): Promise<T | ReturnType<typeof errorResult>> {
  try {
    return await run();
  } catch (err) {
    console.error(`${tool} failed:`, err);
    return errorResult(
      "The sales database did not respond correctly. This call only reads data, so nothing was changed. " +
        "This is usually temporary: try the same call again in a minute.",
    );
  }
}

const cellSchema = z.union([z.string(), z.number(), z.null()]);
const rowSchema = z.record(z.string(), cellSchema);

// One line per row, for clients that show only the text of a result.
function formatRows(rows: Row[]): string {
  return rows.map((row) => Object.entries(row).map(([k, v]) => `${k}=${v ?? "null"}`).join(" | ")).join("\n");
}

const NO_DATA_HINT =
  "No rows for your company. If the company is new, its sales data may not be loaded yet: " +
  "ask a company admin to load it (the seed script).";

// ---- compare_designs: what differs between the two result sets ----

interface Findings {
  rowsInFlat: number;
  rowsInNormalized: number;
  labelsOnlyInFlat: string[];
  labelsOnlyInNormalized: string[];
  totalFlat: number;
  totalNormalized: number;
  difference: number;
}

function compareResults(flat: Row[], normalized: Row[]): Findings {
  const labels = (rows: Row[]) => rows.map((r) => String(r.label));
  const total = (rows: Row[]) => rows.reduce((sum, r) => sum + (typeof r.value === "number" ? r.value : 0), 0);
  const flatLabels = new Set(labels(flat));
  const normalizedLabels = new Set(labels(normalized));
  // Round away floating point noise: these are money amounts or counts.
  const round = (n: number) => Math.round(n * 100) / 100;
  const totalFlat = round(total(flat));
  const totalNormalized = round(total(normalized));
  return {
    rowsInFlat: flat.length,
    rowsInNormalized: normalized.length,
    labelsOnlyInFlat: [...flatLabels].filter((l) => !normalizedLabels.has(l)),
    labelsOnlyInNormalized: [...normalizedLabels].filter((l) => !flatLabels.has(l)),
    totalFlat,
    totalNormalized,
    difference: round(totalFlat - totalNormalized),
  };
}

export function registerSalesTools(server: McpServer, identity: Identity): void {
  // ---- describe_schema ----
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describes the sales database design: for each table, what it holds, its columns, its keys and its row count " +
        "for the signed-in user's company. Use it first, when the user asks how the data is organized, what the tables are, " +
        "or before answering a business question you are unsure about. Call it with no arguments to see every table, " +
        "or name one table. It reads only: it cannot change data and takes no SQL. " +
        "Tables: customers, categories, products, orders, order_items (the normalized design) and flat_sales " +
        "(the original spreadsheet, kept for comparison).",
      inputSchema: z.object({
        table: z
          .enum(SCHEMA_TABLE_IDS, {
            error: `table must be one of: ${SCHEMA_TABLE_IDS.join(", ")}. Leave it out to see every table.`,
          })
          .optional()
          .describe("One table to describe. Leave it out to describe all of them."),
      }),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            name: z.string().describe("The table name."),
            schema: z.string().describe("The database schema it lives in: public or staging."),
            description: z.string().describe("What the table holds."),
            rowsInYourCompany: z.number().int().describe("How many rows the signed-in user's company has in it."),
            columns: z.array(
              z.object({ name: z.string(), type: z.string(), nullable: z.boolean() }),
            ),
            constraints: z
              .array(z.object({ kind: z.string(), definition: z.string() }))
              .describe("Primary key, foreign keys, unique and check rules."),
          }),
        ),
      }),
      annotations: readTool,
    },
    async ({ table }) =>
      guarded("describe_schema", async () => {
        const ids = table ? [table] : [...SCHEMA_TABLE_IDS];
        const tables = await readOnly(async (db) => {
          const described = [];
          for (const id of ids) {
            const info = SCHEMA_TABLES[id];
            const [columns, constraints, count] = await Promise.all([
              query(db, COLUMNS_SQL, [info.schema, id]),
              query(db, CONSTRAINTS_SQL, [`${info.schema}.${id}`]),
              query(db, info.countSql, [identity.orgId]),
            ]);
            described.push({
              name: id,
              schema: info.schema,
              description: info.description,
              rowsInYourCompany: Number(count.rows[0]?.n ?? 0),
              columns: columns.rows.map((c) => ({ name: String(c.name), type: String(c.type), nullable: Boolean(c.nullable) })),
              constraints: constraints.rows.map((c) => ({ kind: String(c.kind), definition: String(c.definition) })),
            });
          }
          return described;
        });
        const text = tables
          .map(
            (t) =>
              `${t.schema}.${t.name} (${t.rowsInYourCompany} rows): ${t.description}\n` +
              `  columns: ${t.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " NOT NULL"}`).join(", ")}\n` +
              t.constraints.map((c) => `  ${c.kind}: ${c.definition}`).join("\n"),
          )
          .join("\n\n");
        return { content: [{ type: "text" as const, text }], structuredContent: { tables } };
      }),
  );

  // ---- answer_business_question ----
  const questionList = QUESTION_IDS.map((id) => `${id} (${QUESTIONS[id].description})`).join("; ");
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten named business questions from the signed-in user's company data. " +
        "Use it for questions about revenue, products, customers, cities and orders. Pick the question that matches " +
        "what the user asked; it cannot run anything else, and it takes no SQL. " +
        `Questions: ${questionList}. ` +
        `Questions that say "takes a limit" return the top rows, default ${LIMIT_DEFAULT}, at most ${LIMIT_MAX}. ` +
        "Revenue is quantity times the price paid on each order line. " +
        "If the user asks something none of these answers, say so instead of guessing.",
      inputSchema: z.object({
        question: z
          .enum(QUESTION_IDS, { error: `question must be one of: ${QUESTION_IDS.join(", ")}.` })
          .describe("Which named question to answer."),
        limit: z
          .number({ error: `limit must be a whole number from 1 to ${LIMIT_MAX}.` })
          .int({ error: `limit must be a whole number from 1 to ${LIMIT_MAX}.` })
          .min(1, { error: `limit must be at least 1. Use a whole number from 1 to ${LIMIT_MAX}.` })
          .max(LIMIT_MAX, { error: `limit is at most ${LIMIT_MAX}. Use a smaller number.` })
          .optional()
          .describe(`How many rows to return, for the questions that take a limit. Default ${LIMIT_DEFAULT}.`),
      }),
      outputSchema: z.object({
        question: z.string().describe("The question that was answered."),
        title: z.string(),
        rows: z.array(rowSchema).describe("The answer, one object per row."),
        rowCount: z.number().int(),
        truncated: z.boolean().describe("True when more rows existed than are shown."),
      }),
      annotations: readTool,
    },
    async ({ question, limit }) =>
      guarded("answer_business_question", async () => {
        const q = QUESTIONS[question];
        // $1 is the company. $2 is the limit, only for statements that end in LIMIT $2.
        const params: unknown[] = q.usesLimit ? [identity.orgId, limit ?? LIMIT_DEFAULT] : [identity.orgId];
        const { rows, truncated } = await readOnly((db) => query(db, q.sql, params));
        const body = rows.length === 0 ? NO_DATA_HINT : formatRows(rows);
        return {
          content: [{ type: "text" as const, text: `${q.title}:\n${body}${truncated ? "\n(more rows exist than are shown)" : ""}` }],
          structuredContent: { question, title: q.title, rows, rowCount: rows.length, truncated },
        };
      }),
  );

  // ---- compare_designs ----
  const comparisonList = COMPARISON_IDS.map((id) => `${id} (${COMPARISONS[id].description})`).join("; ");
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized tables",
      description:
        "Runs the same question against the original flat spreadsheet (staging.flat_sales) and against the normalized tables, " +
        "for the signed-in user's company, and reports how the answers differ and why. " +
        "Use it when the user asks why the normalized design is better, why the spreadsheet gave a customer two cities, " +
        "or why totals or counts do not match. It reads only and takes no SQL. " +
        `Questions: ${comparisonList}.`,
      inputSchema: z.object({
        question: z
          .enum(COMPARISON_IDS, { error: `question must be one of: ${COMPARISON_IDS.join(", ")}.` })
          .describe("Which question to run against both designs."),
      }),
      outputSchema: z.object({
        question: z.string(),
        title: z.string(),
        flat: z.array(rowSchema).describe("The answer from the spreadsheet, as label and value."),
        normalized: z.array(rowSchema).describe("The answer from the normalized tables, as label and value."),
        findings: z.object({
          rowsInFlat: z.number().int(),
          rowsInNormalized: z.number().int(),
          labelsOnlyInFlat: z.array(z.string()).describe("Labels the spreadsheet has and the normalized tables do not."),
          labelsOnlyInNormalized: z.array(z.string()).describe("Labels only the normalized tables have."),
          totalFlat: z.number(),
          totalNormalized: z.number(),
          difference: z.number().describe("totalFlat minus totalNormalized."),
        }),
        whyTheyDiffer: z.string().describe("What the flat design gets wrong for this question."),
      }),
      annotations: readTool,
    },
    async ({ question }) =>
      guarded("compare_designs", async () => {
        const c = COMPARISONS[question];
        const { flat, normalized } = await readOnly(async (db) => ({
          flat: await query(db, c.flatSql, [identity.orgId]),
          normalized: await query(db, c.normalizedSql, [identity.orgId]),
        }));
        const findings = compareResults(flat.rows, normalized.rows);
        if (flat.rows.length === 0 && normalized.rows.length === 0) {
          return errorResult(NO_DATA_HINT);
        }
        const text = [
          `${c.title}, spreadsheet vs normalized tables:`,
          "",
          `Spreadsheet (${findings.rowsInFlat} rows, total ${findings.totalFlat}):`,
          formatRows(flat.rows),
          "",
          `Normalized (${findings.rowsInNormalized} rows, total ${findings.totalNormalized}):`,
          formatRows(normalized.rows),
          "",
          `Only in the spreadsheet: ${findings.labelsOnlyInFlat.join("; ") || "nothing"}`,
          `Only in the normalized tables: ${findings.labelsOnlyInNormalized.join("; ") || "nothing"}`,
          `Difference in totals (spreadsheet minus normalized): ${findings.difference}`,
          "",
          `Why: ${c.whyTheyDiffer}`,
        ].join("\n");
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            question,
            title: c.title,
            flat: flat.rows,
            normalized: normalized.rows,
            findings,
            whyTheyDiffer: c.whyTheyDiffer,
          },
        };
      }),
  );
}
