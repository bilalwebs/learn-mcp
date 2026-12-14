Live `/mcp` URL: https://learn-mcp-step-06.bilalwebs.workers.dev/mcp

# Step 06 notes: row-level security, and which check catches which bug

## How the company is enforced

- **`forTenant(ctx, fn)`** (`src/db/tenant.ts`) is the only way a tool reaches the business database. It opens a transaction, runs `set_config('app.tenant_id', $1, true)` with the company from the verified token as a parameter, runs the tool's queries and commits. The `true` makes the setting last for that transaction only, so a pooled connection never carries one call's company into the next. Read tools ask for it `READ ONLY`.
- **Migration `0007_row_level_security.sql`** enables and **forces** row-level security on all eleven tables that have an `org_id` column (the five final tables and the six staging tables). Each table has one policy, for all commands and all roles, with `USING (org_id = current_setting('app.tenant_id', true))` and the same `WITH CHECK`. With no company set, `current_setting(..., true)` gives NULL (or an empty string after an earlier transaction set it), the comparison is never true, and a query sees nothing and can write nothing. The policy fails closed.
- **The owner's scripts** set the company the same way. Because the policies are forced, they apply to the table owner too, unless its role has `BYPASSRLS`. `scripts/seed.ts` now reads the demo rows as the demo company and writes them as the target company, in two steps. A test runs it as a role without `BYPASSRLS` to prove it.
- **The connector role** (migrations 0005 and 0006) has `NOBYPASSRLS`. Neon's default owner role (`neondb_owner`) does have `BYPASSRLS`, so the Worker must never connect as it. That is why the Hyperdrive config uses `connector`.

## The gaps row-level security does not cover (lesson 19.10)

| Gap | How it is closed here | Checked by |
| --- | --- | --- |
| The company in every key | Every primary key, unique key and foreign key starts with `org_id`, and the cursor of `list_orders` holds only a position, never a company | `integrity.test.ts`, `list-orders.test.ts` |
| "Not found" that tells you a row exists | `create_order` gives the identical message for another company's customer or product as for one that does not exist | `rls.test.ts`, data matrix "same not found" tests |
| `SECURITY DEFINER` functions | There are none in `public` or `staging` | `rls.test.ts` |
| Views the connector reads | There are none. Any view would have to be `security_invoker`, and there are no materialized views | `rls.test.ts` |
| `TRUNCATE` | Revoked from the owner in 0007 and never granted to the connector. Row-level security does not apply to `TRUNCATE` | `rls.test.ts`, `connector-role.test.ts` |
| Hyperdrive query caching | Off on the Hyperdrive config, because a cache keyed on query text does not see the company setting | `cf hyperdrive get` must show `"disabled": true` (a manual check, see below) |
| Rows in logs and errors | Tools log only `describeDbError(err)`: the error kind, the SQLSTATE and Postgres's short message, never the `detail` (which holds row values) or the parameters. Tool errors never include database messages | `tenant.test.ts` |
| Tables with no policy | Any table with an `org_id` column must be in 0007. The connector can read no table without row-level security | `rls.test.ts` |

## Which check catches which bug

The data matrix (`test/db/rls.test.ts`) acts as company alpha against every readable table and every tool. It must find nothing of company beta's, it must see alpha's own rows (so "nothing leaked" is not just "nothing came back"), and it must give a company with no data empty answers. It runs as a role without `BYPASSRLS`, because as the owner it would pass whatever the policies said.

| Planted bug | Caught by the data matrix? | Caught by | Why |
| --- | --- | --- | --- |
| 1. A policy whose `WITH CHECK` is `true` | **Yes**, by the write checks | `rls.test.ts`: "catches a policy whose WITH CHECK is true" | Reads still look right, because `USING` is correct. But acting as alpha, inserting a customer for beta now succeeds instead of being refused, and the matrix's write checks report it. (A policy with no `WITH CHECK` at all would not leak: Postgres then checks new rows with `USING`.) |
| 2. A query outside `forTenant` | **Yes**, by the read checks | `rls.test.ts`: "catches a query outside forTenant" | The connection never set a company, so row-level security shows it nothing: alpha "cannot see its own rows". The bug fails closed rather than leaking, and the matrix notices the missing data. `query-check.test.ts` also fails if a tool file imports `withDb` or opens a connection itself. |
| 3. A tool query with no `org_id` in its `WHERE` clause | **No** | `query-check.test.ts`: the static check of every statement's text, and the run of every statement with row-level security bypassed | Row-level security still hides the other companies' rows, so every tool answer the matrix sees is correct. The bug only shows when the guard is taken away. Two checks look at the queries themselves: a static check that every statement has `org_id = $1` and ties every table alias to `org_id`, and a run of every statement as the owner (which bypasses row-level security) whose result must equal the same statement run under row-level security. The planted query passes the matrix and fails both checks. |

Bugs 1 and 2 are planted inside the tests and removed again. Bug 1 is swapped in and out with one short statement each way, and the real policy is put back even if the test fails. Bug 3 is a copy of the real `monthly_revenue` statement with its filter taken out, so no tool ever runs it.

## MCP Tools Available

- `describe_schema` — Describes the database schema, tables, columns, keys, and row counts.
- `answer_business_question` — Answers predefined business analytics questions such as monthly revenue, top products, best customers, and recent orders.
- `list_orders` — Lists company orders with filtering and pagination support.
- `get_sales_summary` — Provides sales summaries grouped by month, product, or customer.
- `create_order` — Creates new customer orders with order items.
- `compare_designs` — Compares the original flat spreadsheet design with the normalized database design.
- `list_company_members` — Lists company members and is available only for admins.

## Manual verification

- Hyperdrive query caching: `npx cf hyperdrive get ea9598bda73143fe9a2645f737580208` shows `"caching": { "disabled": true }`.
- Migration 0007 is applied to the `step-06` branch with `npm run db:migrate` (the test runs use their own throwaway database).

## Screenshots

- **`chatgpt.png`**: the prompt "List the latest 5 orders" in ChatGPT. It shows the orders table with the seeded data.
- **`claude.png`**: the prompt "Show monthly revenue" in Claude. It shows the monthly revenue table with the seeded data.

## Reflection

In this step, I learned how to secure company data using Row-Level Security (RLS) and how Hyperdrive connects a Cloudflare Worker to a Neon database while using D1 for authentication.

The most challenging part was understanding tenant isolation and configuring the authentication and database setup correctly, but I resolved it by carefully testing each component and verifying the deployment with both ChatGPT and Claude.

Next, I want to continue learning more about PostgreSQL security, database design, and building production-ready MCP servers.
