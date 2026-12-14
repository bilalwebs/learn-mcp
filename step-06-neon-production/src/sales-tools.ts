import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { describeDbError, forTenant } from "./db/tenant";
import type { Identity } from "./identity";
import {
  COLUMNS_SQL,
  COMPARISONS,
  COMPARISON_IDS,
  CONSTRAINTS_SQL,
  INSERT_ORDER_LINES_SQL,
  INSERT_ORDER_SQL,
  LIMIT_DEFAULT,
  LIMIT_MAX,
  LIST_ORDERS_SQL,
  LIST_ORDERS_TOTALS_SQL,
  ORDERS_PAGE_DEFAULT,
  ORDERS_PAGE_MAX,
  ORDER_CUSTOMER_CHOICES_SQL,
  ORDER_CUSTOMER_SQL,
  ORDER_MAX_LINES,
  ORDER_MAX_QUANTITY,
  ORDER_PRODUCTS_SQL,
  ORDER_PRODUCT_CHOICES_SQL,
  ORDER_RESULT_SQL,
  QUESTIONS,
  QUESTION_IDS,
  SCHEMA_TABLES,
  SCHEMA_TABLE_IDS,
  SUMMARY_GROUPS,
  SUMMARY_GROUP_IDS,
  decodeOrdersCursor,
  encodeOrdersCursor,
  query,
  type Row,
} from "./sales-queries";

// The sales tools. All but create_order are read-only, and none of them takes SQL, a table name
// as free text, a company or a user. What the model can choose is an enum value and,
// for some questions, a row limit. The company is always identity.orgId, which
// /mcp took from the verified token and re-checked against the member table.

// Hosts use these to decide when to ask before running a tool. Every tool except create_order only reads.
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
    console.error(`${tool} failed: ${describeDbError(err)}`);
    return errorResult(
      "The sales database did not respond correctly. This call only reads data, so nothing was changed. " +
        "This is usually temporary: try the same call again in a minute.",
    );
  }
}

// A calendar day as YYYY-MM-DD. The round trip through Date rejects days that do not
// exist (2026-02-31), which Postgres would otherwise report as an unhelpful database error.
function isoDate(field: string) {
  const message = `${field} must be a real date written as YYYY-MM-DD, for example 2026-03-31.`;
  return z
    .string({ error: message })
    .regex(/^\d{4}-\d{2}-\d{2}$/, { error: message })
    .refine(
      (s) => {
        const day = new Date(`${s}T00:00:00Z`);
        return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(s);
      },
      { error: message },
    );
}
// Text to look for inside a name. Bounded, and only ever passed to SQL as a parameter.
function filterText(field: string) {
  return z
    .string({ error: `${field} must be text.` })
    .trim()
    .min(1, { error: `${field} must not be empty. Leave it out to skip this filter.` })
    .max(100, { error: `${field} is too long. Use at most 100 characters.` });
}
// create_order is the one tool that changes data. It adds an order, never edits or removes
// one, so it is not destructive; calling it twice makes two orders, so it is not idempotent.
const writeTool = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
// Like guarded, but the message is about a write. The transaction is all or nothing, so an
// order is never half saved; if the reply was lost, the order may still exist, so the model
// is told to look before it retries (a second call would make a second order).
async function guardedWrite<T>(tool: string, run: () => Promise<T>): Promise<T | ReturnType<typeof errorResult>> {
  try {
    return await run();
  } catch (err) {
    console.error(`${tool} failed: ${describeDbError(err)}`);
    return errorResult(
      "The order could not be saved. An order is saved completely or not at all, so nothing is half done. " +
        "Before trying again, check with list_orders that the order was not created, so it is not entered twice.",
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
        const tables = await forTenant(identity, async (db) => {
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
        }, { readOnly: true });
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
        const { rows, truncated } = await forTenant(identity, (db) => query(db, q.sql, params), { readOnly: true });
        const body = rows.length === 0 ? NO_DATA_HINT : formatRows(rows);
        return {
          content: [{ type: "text" as const, text: `${q.title}:\n${body}${truncated ? "\n(more rows exist than are shown)" : ""}` }],
          structuredContent: { question, title: q.title, rows, rowCount: rows.length, truncated },
        };
      }),
  );

  // ---- list_orders ----
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists the signed-in user's company's orders, newest first, one page at a time, with the customer, the number of lines " +
        "and the order total. Use it when the user wants to see, browse or find orders. " +
        "Narrow it with a date range (fromDate, toDate as YYYY-MM-DD, both days included), a customer name and a product name " +
        "(each matches part of the name, ignoring case). The product filter keeps whole orders that contain a matching product. " +
        `A page has ${ORDERS_PAGE_DEFAULT} orders unless you set pageSize (at most ${ORDERS_PAGE_MAX}). ` +
        "The reply also says how many orders match in all and their total revenue. " +
        "When nextCursor is not null there are more orders: call again with the same filters and cursor set to that value. " +
        "Never invent a cursor. It reads only and takes no SQL.",
      inputSchema: z.object({
        fromDate: isoDate("fromDate").optional().describe("Only orders on or after this day, as YYYY-MM-DD."),
        toDate: isoDate("toDate").optional().describe("Only orders on or before this day, as YYYY-MM-DD."),
        customer: filterText("customer").optional().describe("Only orders whose customer name contains this text."),
        product: filterText("product").optional().describe("Only orders that include a product whose name contains this text."),
        pageSize: z
          .number({ error: `pageSize must be a whole number from 1 to ${ORDERS_PAGE_MAX}.` })
          .int({ error: `pageSize must be a whole number from 1 to ${ORDERS_PAGE_MAX}.` })
          .min(1, { error: `pageSize must be at least 1. Use a whole number from 1 to ${ORDERS_PAGE_MAX}.` })
          .max(ORDERS_PAGE_MAX, { error: `pageSize is at most ${ORDERS_PAGE_MAX}. Use a smaller number.` })
          .optional()
          .describe(`How many orders to return. Default ${ORDERS_PAGE_DEFAULT}.`),
        cursor: z
          .string({ error: "cursor must be the nextCursor text from the previous page." })
          .min(1, { error: "cursor must be the nextCursor text from the previous page. Leave it out for the first page." })
          .max(512, { error: "cursor is too long. Use the nextCursor text exactly as it was returned." })
          .optional()
          .describe("Leave out for the first page. For the next page, pass the nextCursor from the previous page."),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            orderId: z.string(),
            orderedAt: z.string().describe("Order date and time, YYYY-MM-DD HH:MM."),
            customer: z.string(),
            lines: z.number().int().describe("Number of order lines."),
            total: z.number().describe("Order total: quantity times the price paid, summed over the lines."),
          }),
        ),
        returned: z.number().int().describe("How many orders are on this page."),
        totalMatching: z.number().int().describe("How many orders match the filters in all, across every page."),
        totalRevenue: z.number().describe("The revenue of all the matching orders."),
        nextCursor: z.string().nullable().describe("Pass this as cursor to get the next page. Null when this is the last page."),
      }),
      annotations: readTool,
    },
    async ({ fromDate, toDate, customer, product, pageSize, cursor }) =>
      guarded("list_orders", async () => {
        if (fromDate && toDate && fromDate > toDate) {
          return errorResult("fromDate is after toDate. Swap them, or leave one out.");
        }
        const position = cursor === undefined ? null : decodeOrdersCursor(cursor);
        if (cursor !== undefined && !position) {
          return errorResult("That cursor is not valid. Leave cursor out to start from the first page, or use the nextCursor text exactly as it was returned.");
        }
        const size = pageSize ?? ORDERS_PAGE_DEFAULT;
        // $1 company, $2 to $5 the filters, $6 and $7 the cursor position, $8 page size + 1.
        const filters = [identity.orgId, fromDate ?? null, toDate ?? null, customer ?? null, product ?? null];
        const { page, totals } = await forTenant(
          identity,
          async (db) => ({
            page: await query(db, LIST_ORDERS_SQL, [...filters, position?.ts ?? null, position?.id ?? null, size + 1]),
            totals: await query(db, LIST_ORDERS_TOTALS_SQL, filters),
          }),
          { readOnly: true },
        );
        const hasMore = page.rows.length > size;
        const shown = page.rows.slice(0, size);
        const last = shown[shown.length - 1];
        const nextCursor = hasMore && last ? encodeOrdersCursor({ ts: String(last.cursor_ts), id: String(last.order_id) }) : null;
        const orders = shown.map((r) => ({
          orderId: String(r.order_id),
          orderedAt: String(r.ordered_at),
          customer: String(r.customer_name),
          lines: Number(r.lines),
          total: Number(r.total),
        }));
        const totalMatching = Number(totals.rows[0]?.orders ?? 0);
        const totalRevenue = Number(totals.rows[0]?.revenue ?? 0);
        const body =
          orders.length === 0
            ? totalMatching === 0
              ? "No orders match."
              : "No more orders: that was the last page."
            : orders.map((o) => `${o.orderId} | ${o.orderedAt} | ${o.customer} | ${o.lines} lines | total ${o.total}`).join("\n");
        const text =
          `${body}\nShowing ${orders.length} of ${totalMatching} matching orders (revenue ${totalRevenue}).` +
          (nextCursor ? `\nMore orders exist: call list_orders again with the same filters and cursor="${nextCursor}".` : "");
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { orders, returned: orders.length, totalMatching, totalRevenue, nextCursor },
        };
      }),
  );
  // ---- get_sales_summary ----
  server.registerTool(
    "get_sales_summary",
    {
      title: "Sales summary",
      description:
        "Summarizes the signed-in user's company's sales: revenue and order counts grouped by month, by product or by customer, " +
        "plus the company's overall totals. Use it for totals, trends and rankings, not to list individual orders (use list_orders for that). " +
        "groupBy=month gives every month, oldest first. groupBy=product gives the top products by revenue, and groupBy=customer " +
        `the best customers by revenue; both take a limit, default ${LIMIT_DEFAULT}, at most ${LIMIT_MAX}, and say when more exist. ` +
        "Revenue is quantity times the price paid on each order line. It reads only and takes no SQL.",
      inputSchema: z.object({
        groupBy: z
          .enum(SUMMARY_GROUP_IDS, { error: `groupBy must be one of: ${SUMMARY_GROUP_IDS.join(", ")}.` })
          .describe("How to group the totals: month, product or customer."),
        limit: z
          .number({ error: `limit must be a whole number from 1 to ${LIMIT_MAX}.` })
          .int({ error: `limit must be a whole number from 1 to ${LIMIT_MAX}.` })
          .min(1, { error: `limit must be at least 1. Use a whole number from 1 to ${LIMIT_MAX}.` })
          .max(LIMIT_MAX, { error: `limit is at most ${LIMIT_MAX}. Use a smaller number.` })
          .optional()
          .describe(`For groupBy product or customer: how many rows to return. Default ${LIMIT_DEFAULT}. Ignored for month.`),
      }),
      outputSchema: z.object({
        groupBy: z.string(),
        title: z.string(),
        rows: z.array(rowSchema).describe("The totals, one object per month, product or customer."),
        rowCount: z.number().int(),
        moreRowsExist: z.boolean().describe("True when more rows exist than are shown."),
        totalOrders: z.number().int().describe("All of the company's orders, whatever the grouping."),
        totalRevenue: z.number().describe("All of the company's revenue, whatever the grouping."),
      }),
      annotations: readTool,
    },
    async ({ groupBy, limit }) =>
      guarded("get_sales_summary", async () => {
        const q = QUESTIONS[SUMMARY_GROUPS[groupBy]];
        const wanted = limit ?? LIMIT_DEFAULT;
        // One extra row tells us whether more exist. The limit stays a parameter ($2).
        const params: unknown[] = q.usesLimit ? [identity.orgId, wanted + 1] : [identity.orgId];
        // The overall totals reuse list_orders' totals statement with no filters.
        const { grouped, totals } = await forTenant(
          identity,
          async (db) => ({
            grouped: await query(db, q.sql, params),
            totals: await query(db, LIST_ORDERS_TOTALS_SQL, [identity.orgId, null, null, null, null]),
          }),
          { readOnly: true },
        );
        const rows = q.usesLimit ? grouped.rows.slice(0, wanted) : grouped.rows;
        const moreRowsExist = q.usesLimit ? grouped.rows.length > wanted : grouped.truncated;
        const totalOrders = Number(totals.rows[0]?.orders ?? 0);
        const totalRevenue = Number(totals.rows[0]?.revenue ?? 0);
        const body = rows.length === 0 ? NO_DATA_HINT : formatRows(rows);
        const text =
          `${q.title}:\n${body}${moreRowsExist ? "\n(more rows exist than are shown)" : ""}\n` +
          `Company totals: ${totalOrders} orders, revenue ${totalRevenue}.`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { groupBy, title: q.title, rows, rowCount: rows.length, moreRowsExist, totalOrders, totalRevenue },
        };
      }),
  );
  // ---- create_order ----
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Creates one new order for a customer of the signed-in user's company, with one or more lines. " +
        "Use it only when the user clearly asks to record or place an order, and confirm the customer, products and quantities with them first. " +
        "Give the customer's id and a list of lines, each with a product id and a whole-number quantity. " +
        `An order has 1 to ${ORDER_MAX_LINES} lines, each product at most once, with a quantity from 1 to ${ORDER_MAX_QUANTITY}. ` +
        "You never set a price: each line is priced at the product's current catalog price, and that price is kept on the line. " +
        "The order date is now. If a customer or product id is not found, the reply lists the valid ids so you can retry. " +
        "Each call creates a new order, so do not repeat a call that worked. The order is saved completely or not at all.",
      inputSchema: z.object({
        customerId: z
          .number({ error: "customerId must be the customer's whole-number id." })
          .int({ error: "customerId must be the customer's whole-number id." })
          .positive({ error: "customerId must be a positive whole number." })
          .describe("The id of the customer placing the order."),
        items: z
          .array(
            z.object({
              productId: z
                .number({ error: "productId must be the product's whole-number id." })
                .int({ error: "productId must be the product's whole-number id." })
                .positive({ error: "productId must be a positive whole number." }),
              quantity: z
                .number({ error: `quantity must be a whole number from 1 to ${ORDER_MAX_QUANTITY}.` })
                .int({ error: `quantity must be a whole number from 1 to ${ORDER_MAX_QUANTITY}.` })
                .min(1, { error: `quantity must be at least 1. Use a whole number from 1 to ${ORDER_MAX_QUANTITY}.` })
                .max(ORDER_MAX_QUANTITY, { error: `quantity is at most ${ORDER_MAX_QUANTITY}. Use a smaller number.` }),
            }),
            { error: "items must be a list of lines, each with a productId and a quantity." },
          )
          .min(1, { error: "items must have at least one line." })
          .max(ORDER_MAX_LINES, { error: `items has too many lines: an order has at most ${ORDER_MAX_LINES}. Split it into two orders.` })
          .refine((lines) => new Set(lines.map((l) => l.productId)).size === lines.length, {
            error: "items lists the same productId more than once. Give each product one line with the total quantity.",
          })
          .describe("The order lines: which products, and how many of each."),
      }),
      outputSchema: z.object({
        orderId: z.string().describe("The new order's id."),
        customerId: z.number().int(),
        customer: z.string(),
        lines: z.array(
          z.object({
            lineNo: z.number().int(),
            productId: z.number().int(),
            product: z.string(),
            quantity: z.number().int(),
            unitPrice: z.number().describe("The price paid per unit, copied from the catalog when the order was created."),
            lineTotal: z.number(),
          }),
        ),
        total: z.number().describe("The order total: the sum of the line totals."),
      }),
      annotations: writeTool,
    },
    async ({ customerId, items }) =>
      guardedWrite("create_order", async () => {
        // The id is made here, never by the model, so two orders can never share one.
        const orderId = `ORD-${crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`;
        const productIds = items.map((l) => l.productId);
        const outcome = await forTenant(identity, async (db) => {
          const found = await query(db, ORDER_CUSTOMER_SQL, [identity.orgId, customerId]);
          const customer = found.rows[0];
          if (!customer) {
            const choices = await query(db, ORDER_CUSTOMER_CHOICES_SQL, [identity.orgId]);
            const list = choices.rows.map((c) => `${c.customer_id} = ${c.customer_name}`).join("; ");
            return { ok: false as const, problem: `No customer with id ${customerId} in your company. Valid customers: ${list || "none yet"}. Nothing was saved.` };
          }
          const known = await query(db, ORDER_PRODUCTS_SQL, [identity.orgId, productIds]);
          const knownIds = new Set(known.rows.map((p) => Number(p.product_id)));
          const missing = productIds.filter((id) => !knownIds.has(id));
          if (missing.length > 0) {
            const choices = await query(db, ORDER_PRODUCT_CHOICES_SQL, [identity.orgId]);
            const list = choices.rows.map((p) => `${p.product_id} = ${p.product_name} (${p.price})`).join("; ");
            return { ok: false as const, problem: `No product with id ${missing.join(", ")} in your company. Valid products: ${list || "none yet"}. Nothing was saved.` };
          }
          // The order and its lines go in together. If any statement fails, the whole
          // transaction is rolled back and no order exists.
          await db.query(INSERT_ORDER_SQL, [identity.orgId, orderId, customerId]);
          const inserted = await db.query(INSERT_ORDER_LINES_SQL, [
            identity.orgId,
            orderId,
            items.map((_, i) => i + 1),
            productIds,
            items.map((l) => l.quantity),
          ]);
          // A product removed since the check above would give fewer lines than asked for.
          if (inserted.rowCount !== items.length) throw new Error("order lines were not all inserted");
          const lines = await query(db, ORDER_RESULT_SQL, [identity.orgId, orderId]);
          return { ok: true as const, customer: String(customer.customer_name), lines: lines.rows };
        });
        if (!outcome.ok) return errorResult(outcome.problem);
        const lines = outcome.lines.map((r) => ({
          lineNo: Number(r.line_no),
          productId: Number(r.product_id),
          product: String(r.product_name),
          quantity: Number(r.quantity),
          unitPrice: Number(r.unit_price),
          lineTotal: Number(r.line_total),
        }));
        const total = Math.round(lines.reduce((sum, l) => sum + l.lineTotal, 0) * 100) / 100;
        const text =
          `Created order ${orderId} for ${outcome.customer}:\n` +
          lines.map((l) => `${l.lineNo}. ${l.product} x ${l.quantity} at ${l.unitPrice} = ${l.lineTotal}`).join("\n") +
          `\nOrder total: ${total}.`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { orderId, customerId, customer: outcome.customer, lines, total },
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
        const { flat, normalized } = await forTenant(
          identity,
          async (db) => ({
            flat: await query(db, c.flatSql, [identity.orgId]),
            normalized: await query(db, c.normalizedSql, [identity.orgId]),
          }),
          { readOnly: true },
        );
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
