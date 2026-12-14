import type pg from "pg";

// Every SQL statement the sales tools can run is written here, by hand, and nowhere
// else. A tool picks one by NAME from an enum. The model never sends SQL, a table
// name or a column name, so there is nothing to inject into.
//
// Two rules hold for every statement:
//   1. $1 is always the caller's company (identity.orgId, from the verified token),
//      and every table in the statement is filtered on it, in the WHERE and in every
//      JOIN. Values the model chooses (such as a limit) are only ever extra
//      parameters ($2, ...), never part of the SQL text.
//   2. Statements run only through forTenant (src/db/tenant.ts), which opens a transaction
//      for the caller's company. The read tools ask for it READ ONLY, so even a mistake
//      here could not change data. The only writer is create_order (all or nothing).
//
// Row-level security (migration 0007) makes the database enforce rule 1 itself, as a second
// guard: a statement that forgot its org_id filter would still see only the caller's rows.
// test/db/query-check.test.ts checks rule 1 on the statements themselves, because that is the
// one bug row-level security hides.

export type Cell = string | number | null;
export type Row = Record<string, Cell>;

// Responses must fit in a model's context, so a result is cut at this many rows.
export const MAX_ROWS = 50;
export const LIMIT_DEFAULT = 5;
export const LIMIT_MAX = 20;

// Run one fixed statement with its parameters. Numbers come back as JavaScript numbers
// because the SQL below casts money and counts (::float8, ::int); dates are formatted
// as text in the SQL.
export async function query(db: pg.Client, sql: string, params: unknown[]): Promise<{ rows: Row[]; truncated: boolean }> {
  const result = await db.query<Row>(sql, params);
  return { rows: result.rows.slice(0, MAX_ROWS), truncated: result.rows.length > MAX_ROWS };
}

// ---- answer_business_question: ten named questions ----

export const QUESTION_IDS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "orders_per_customer",
  "price_changes",
  "slowest_products",
  "recent_orders",
] as const;
export type QuestionId = (typeof QUESTION_IDS)[number];

export interface Question {
  title: string;
  // What it answers, in words the model can match to a user's question.
  description: string;
  // True when the statement ends in LIMIT $2.
  usesLimit: boolean;
  sql: string;
}

// Revenue is quantity x unit_price on the order lines: the price actually paid, not
// today's catalog price.
export const QUESTIONS: Record<QuestionId, Question> = {
  monthly_revenue: {
    title: "Monthly revenue",
    description: "Revenue and number of orders for each month, oldest first.",
    usesLimit: false,
    sql: `
      SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int AS orders,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
      FROM public.orders o
      JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY 1`,
  },
  top_products: {
    title: "Top products",
    description: "The products that earned the most revenue, with units sold. Takes a limit.",
    usesLimit: true,
    sql: `
      SELECT p.product_name, c.category_name,
             sum(i.quantity)::int AS units_sold,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
      FROM public.order_items i
      JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = $1
      GROUP BY p.product_id, p.product_name, c.category_name
      ORDER BY revenue DESC, p.product_name
      LIMIT $2`,
  },
  best_customers: {
    title: "Best customers",
    description: "The customers who spent the most, with their city and number of orders. Takes a limit.",
    usesLimit: true,
    sql: `
      SELECT cu.customer_name, cu.customer_city,
             count(DISTINCT o.order_id)::int AS orders,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
      FROM public.customers cu
      JOIN public.orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.customer_name, cu.customer_city
      ORDER BY revenue DESC, cu.customer_name
      LIMIT $2`,
  },
  revenue_by_category: {
    title: "Revenue by category",
    description: "Units sold and revenue for each product category.",
    usesLimit: false,
    sql: `
      SELECT c.category_name,
             sum(i.quantity)::int AS units_sold,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
      FROM public.order_items i
      JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = $1
      GROUP BY c.category_id, c.category_name
      ORDER BY revenue DESC, c.category_name`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    description: "Number of customers and revenue for each city the customers are in.",
    usesLimit: false,
    sql: `
      SELECT cu.customer_city,
             count(DISTINCT cu.customer_id)::int AS customers,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
      FROM public.customers cu
      JOIN public.orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_city
      ORDER BY revenue DESC, cu.customer_city`,
  },
  average_order_value: {
    title: "Average order value",
    description: "One row: how many orders, total revenue and the average value of an order.",
    usesLimit: false,
    sql: `
      SELECT count(*)::int AS orders,
             round(sum(total), 2)::float8 AS revenue,
             round(avg(total), 2)::float8 AS average_order_value
      FROM (
        SELECT o.order_id, sum(i.quantity * i.unit_price) AS total
        FROM public.orders o
        JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = $1
        GROUP BY o.order_id
      ) AS order_totals`,
  },
  orders_per_customer: {
    title: "Orders per customer",
    description: "Every customer with their number of orders and revenue, including customers who have not ordered.",
    usesLimit: false,
    sql: `
      SELECT cu.customer_name,
             count(DISTINCT o.order_id)::int AS orders,
             round(coalesce(sum(i.quantity * i.unit_price), 0), 2)::float8 AS revenue
      FROM public.customers cu
      LEFT JOIN public.orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      LEFT JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.customer_name
      ORDER BY orders DESC, cu.customer_name`,
  },
  price_changes: {
    title: "Price changes",
    description:
      "Products that were sold at a price different from today's catalog price, with the lowest and highest price paid. " +
      "Shows why each order line keeps the price at the time of sale.",
    usesLimit: false,
    sql: `
      SELECT p.product_name,
             p.catalog_price::float8 AS catalog_price,
             min(i.unit_price)::float8 AS lowest_price_paid,
             max(i.unit_price)::float8 AS highest_price_paid,
             count(*)::int AS order_lines
      FROM public.products p
      JOIN public.order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.product_id, p.product_name, p.catalog_price
      HAVING min(i.unit_price) <> p.catalog_price OR max(i.unit_price) <> p.catalog_price
      ORDER BY p.product_name`,
  },
  slowest_products: {
    title: "Slowest products",
    description: "The products that sold the fewest units, including products never sold. Takes a limit.",
    usesLimit: true,
    sql: `
      SELECT p.product_name, c.category_name,
             coalesce(sum(i.quantity), 0)::int AS units_sold
      FROM public.products p
      JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      LEFT JOIN public.order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.product_id, p.product_name, c.category_name
      ORDER BY units_sold, p.product_name
      LIMIT $2`,
  },
  recent_orders: {
    title: "Recent orders",
    description: "The most recent orders with the customer, number of lines and order total. Takes a limit.",
    usesLimit: true,
    sql: `
      SELECT o.order_id,
             to_char(o.order_date, 'YYYY-MM-DD HH24:MI') AS ordered_at,
             cu.customer_name,
             count(*)::int AS lines,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS total
      FROM public.orders o
      JOIN public.customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.org_id, o.order_id, o.order_date, cu.customer_name
      ORDER BY o.order_date DESC, o.order_id DESC
      LIMIT $2`,
  },
};

// ---- create_order: the statements of the one write tool ----
// $1 is the company in every statement here too. Customer and product ids come from the
// model but are only ever parameters. The price is never taken from the model: the order
// lines copy the product's current catalog price in the database itself.
export const ORDER_MAX_LINES = 20;
export const ORDER_MAX_QUANTITY = 1000;
export const ORDER_CUSTOMER_SQL = `
  SELECT customer_id, customer_name
  FROM public.customers
  WHERE org_id = $1 AND customer_id = $2`;
// Shown to the model when it names a customer that does not exist, so it can retry.
export const ORDER_CUSTOMER_CHOICES_SQL = `
  SELECT customer_id, customer_name
  FROM public.customers
  WHERE org_id = $1
  ORDER BY customer_id
  LIMIT 20`;
export const ORDER_PRODUCTS_SQL = `
  SELECT product_id
  FROM public.products
  WHERE org_id = $1 AND product_id = ANY($2::int[])`;
export const ORDER_PRODUCT_CHOICES_SQL = `
  SELECT product_id, product_name, catalog_price::float8 AS price
  FROM public.products
  WHERE org_id = $1
  ORDER BY product_id
  LIMIT 20`;
export const INSERT_ORDER_SQL = `
  INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
  VALUES ($1, $2, $3, now() AT TIME ZONE 'UTC')`;
// $3, $4 and $5 are parallel arrays: line number, product id, quantity. unit_price is
// copied from the product row in the same statement, as designed in step 5: it is the
// price paid on that line and must not change when the catalog price does.
export const INSERT_ORDER_LINES_SQL = `
  INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
  SELECT $1, $2, t.line_no, t.product_id, t.quantity, p.catalog_price
  FROM unnest($3::int[], $4::int[], $5::int[]) AS t(line_no, product_id, quantity)
  JOIN public.products p ON p.org_id = $1 AND p.product_id = t.product_id`;
export const ORDER_RESULT_SQL = `
  SELECT i.line_no, i.product_id, p.product_name, i.quantity,
         i.unit_price::float8 AS unit_price,
         round(i.quantity * i.unit_price, 2)::float8 AS line_total
  FROM public.order_items i
  JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
  WHERE i.org_id = $1 AND i.order_id = $2
  ORDER BY i.line_no`;

// ---- get_sales_summary: totals by month, product or customer ----
// The summary tool does not have SQL of its own. Each way of grouping is one of the
// named questions above, so there is one definition of "revenue by month" (and of the
// top products and best customers) however the model asks for it.
export const SUMMARY_GROUPS = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
} as const satisfies Record<string, QuestionId>;
export const SUMMARY_GROUP_IDS = ["month", "product", "customer"] as const;
export type SummaryGroup = keyof typeof SUMMARY_GROUPS;

// ---- list_orders: filters and cursor pagination ----
export const ORDERS_PAGE_DEFAULT = 10;
export const ORDERS_PAGE_MAX = 25;

// The filters, shared by the page and the totals so they always agree. Every value the
// model chooses is a parameter, never part of the text:
//   $1 company, $2 from date, $3 to date (inclusive), $4 customer name contains,
//   $5 product name contains. A NULL parameter means "no filter".
// Names are matched with strpos on lower-cased text, not LIKE, so a % or _ typed by
// the model is just a character. The product filter keeps whole orders that have a
// matching line; it does not cut an order down to that line.
const ORDER_FILTERS = `
  o.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2::date)
  AND ($3::date IS NULL OR o.order_date < $3::date + 1)
  AND ($4::text IS NULL OR strpos(lower(cu.customer_name), lower($4::text)) > 0)
  AND ($5::text IS NULL OR EXISTS (
        SELECT 1
        FROM public.order_items fi
        JOIN public.products fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
        WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id
          AND strpos(lower(fp.product_name), lower($5::text)) > 0))`;

// One page, newest first. Keyset pagination: $6 and $7 are the (date, id) of the last
// order of the previous page, and the page starts just after it. Unlike OFFSET, this
// stays correct and fast when orders are added between pages. $8 is the page size plus
// one, so the caller can tell whether there is a next page.
export const LIST_ORDERS_SQL = `
  SELECT o.order_id,
         to_char(o.order_date, 'YYYY-MM-DD HH24:MI') AS ordered_at,
         to_char(o.order_date, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS cursor_ts,
         cu.customer_name,
         count(*)::int AS lines,
         round(sum(i.quantity * i.unit_price), 2)::float8 AS total
  FROM public.orders o
  JOIN public.customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE ${ORDER_FILTERS}
    AND ($6::timestamp IS NULL OR (o.order_date, o.order_id) < ($6::timestamp, $7::text))
  GROUP BY o.org_id, o.order_id, o.order_date, cu.customer_name
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $8`;

// How many orders match the filters in all, and their revenue, so the model can say
// "showing 10 of 37" without paging through everything.
export const LIST_ORDERS_TOTALS_SQL = `
  SELECT count(DISTINCT o.order_id)::int AS orders,
         coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS revenue
  FROM public.orders o
  JOIN public.customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE ${ORDER_FILTERS}`;

// The cursor the model hands back to get the next page. It holds only a position (the
// date and id of the last order seen), never a company: the company always comes from
// the verified token, so a cursor cannot be used to read another company's rows.
// It is opaque to the model, but it is not secret and not signed, so it is checked
// like any other input.
export interface OrdersCursor {
  ts: string;
  id: string;
}
const CURSOR_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/;
export function encodeOrdersCursor(cursor: OrdersCursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
// Returns null for anything that is not a cursor this tool produced.
export function decodeOrdersCursor(text: string): OrdersCursor | null {
  try {
    const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof parsed !== "object" || parsed === null) return null;
    const { ts, id } = parsed as Record<string, unknown>;
    if (typeof ts !== "string" || !CURSOR_TS.test(ts)) return null;
    if (typeof id !== "string" || id.length === 0 || id.length > 128) return null;
    return { ts, id };
  } catch {
    return null;
  }
}

// ---- compare_designs: the same question against the flat table and the 3NF tables ----

export const COMPARISON_IDS = [
  "revenue_by_category",
  "revenue_by_customer",
  "revenue_by_product",
  "customers_by_city",
] as const;
export type ComparisonId = (typeof COMPARISON_IDS)[number];

export interface Comparison {
  title: string;
  description: string;
  // What the flat design gets wrong here, in plain words. Static, so it can be checked.
  whyTheyDiffer: string;
  // Both statements return two columns: label (text) and value (number), and take
  // the company as $1. The flat one reads staging.flat_sales, the other the final tables.
  flatSql: string;
  normalizedSql: string;
}

export const COMPARISONS: Record<ComparisonId, Comparison> = {
  revenue_by_category: {
    title: "Revenue by category",
    description: "Revenue for each category, from the spreadsheet and from the normalized tables.",
    whyTheyDiffer:
      "The spreadsheet stores the category as typed on every row, so one category appears under two spellings " +
      "('Paper' and 'Stationery > Paper'), and a row holding two products in one cell has the list 'Writing, Office' " +
      "as a category of its own. The normalized tables store each category once and each product points to it.",
    flatSql: `
      SELECT category_name AS label,
             round(sum(quantity * unit_price), 2)::float8 AS value
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY category_name
      ORDER BY label`,
    normalizedSql: `
      SELECT c.category_name AS label,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS value
      FROM public.order_items i
      JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = $1
      GROUP BY c.category_name
      ORDER BY label`,
  },
  revenue_by_customer: {
    title: "Revenue by customer",
    description: "Revenue for each customer, from the spreadsheet and from the normalized tables.",
    whyTheyDiffer:
      "The spreadsheet repeats the customer's city on every row, and it disagrees with itself when a customer moved " +
      "and only some rows were updated. Grouping by name and city splits one customer into two. " +
      "The normalized tables hold the customer once, with one city.",
    flatSql: `
      SELECT customer_name || ' (' || customer_city || ')' AS label,
             round(sum(quantity * unit_price), 2)::float8 AS value
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY customer_name, customer_city
      ORDER BY label`,
    normalizedSql: `
      SELECT cu.customer_name || ' (' || cu.customer_city || ')' AS label,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS value
      FROM public.customers cu
      JOIN public.orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.customer_name, cu.customer_city
      ORDER BY label`,
  },
  revenue_by_product: {
    title: "Revenue by product",
    description: "Revenue for each product, from the spreadsheet and from the normalized tables.",
    whyTheyDiffer:
      "One spreadsheet row holds two products in a single cell, with one quantity and one price for both, so it shows " +
      "up as a product that does not exist and its revenue is wrong. The normalized tables have one order line per product, " +
      "each with its own price.",
    flatSql: `
      SELECT product_name AS label,
             round(sum(quantity * unit_price), 2)::float8 AS value
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY product_name
      ORDER BY label`,
    normalizedSql: `
      SELECT p.product_name AS label,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS value
      FROM public.order_items i
      JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.org_id = $1
      GROUP BY p.product_id, p.product_name
      ORDER BY label`,
  },
  customers_by_city: {
    title: "Customers by city",
    description: "How many customers live in each city, from the spreadsheet and from the normalized tables.",
    whyTheyDiffer:
      "A customer whose city differs between rows is counted in every city they appear in, so the spreadsheet counts " +
      "more customers than there are. The normalized tables hold each customer once, in one city.",
    flatSql: `
      SELECT customer_city AS label,
             count(DISTINCT customer_email)::float8 AS value
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY customer_city
      ORDER BY label`,
    normalizedSql: `
      SELECT customer_city AS label,
             count(*)::float8 AS value
      FROM public.customers
      WHERE org_id = $1
      GROUP BY customer_city
      ORDER BY label`,
  },
};

// ---- describe_schema ----

export const SCHEMA_TABLE_IDS = ["customers", "categories", "products", "orders", "order_items", "flat_sales"] as const;
export type SchemaTableId = (typeof SCHEMA_TABLE_IDS)[number];

export interface SchemaTable {
  schema: "public" | "staging";
  description: string;
  // The caller's own row count. The table name is a fixed literal here, because a
  // table name cannot be a query parameter.
  countSql: string;
}

export const SCHEMA_TABLES: Record<SchemaTableId, SchemaTable> = {
  customers: {
    schema: "public",
    description: "One row per customer. A customer's name, email and city are stored here once.",
    countSql: "SELECT count(*)::int AS n FROM public.customers WHERE org_id = $1",
  },
  categories: {
    schema: "public",
    description: "One row per product category, so a category's name is stored once.",
    countSql: "SELECT count(*)::int AS n FROM public.categories WHERE org_id = $1",
  },
  products: {
    schema: "public",
    description: "One row per product, with its category and today's catalog price.",
    countSql: "SELECT count(*)::int AS n FROM public.products WHERE org_id = $1",
  },
  orders: {
    schema: "public",
    description: "One row per order: who placed it and when. Its lines are in order_items.",
    countSql: "SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1",
  },
  order_items: {
    schema: "public",
    description:
      "One row per order line: the product, the quantity and unit_price, the price paid at the time of sale. " +
      "unit_price is a copy on purpose, so a later catalog price change does not rewrite history.",
    countSql: "SELECT count(*)::int AS n FROM public.order_items WHERE org_id = $1",
  },
  flat_sales: {
    schema: "staging",
    description:
      "The original messy spreadsheet, kept for comparison: one row per order line with the customer's and " +
      "product's details repeated on every row. Not a design to build on. See compare_designs.",
    countSql: "SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = $1",
  },
};

// Column and constraint details come from Postgres itself, so they cannot drift from the
// real tables. Schema and table are parameters ($1, $2), taken from the fixed map above.
export const COLUMNS_SQL = `
  SELECT column_name AS name, data_type AS type, (is_nullable = 'YES') AS nullable
  FROM information_schema.columns
  WHERE table_schema = $1 AND table_name = $2
  ORDER BY ordinal_position`;

export const CONSTRAINTS_SQL = `
  SELECT CASE contype WHEN 'p' THEN 'primary key' WHEN 'f' THEN 'foreign key'
                      WHEN 'u' THEN 'unique' WHEN 'c' THEN 'check' END AS kind,
         pg_get_constraintdef(oid) AS definition
  FROM pg_constraint
  WHERE conrelid = to_regclass($1) AND contype IN ('p', 'f', 'u', 'c')
  ORDER BY contype, conname`;
