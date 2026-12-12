Live `/mcp` URL: https://learn-mcp-step-05.bilalwebs.workers.dev/mcp

# Step 05 notes: from a messy spreadsheet to a 3NF sales database

In this step the Step 04 server (Better Auth sign-in, companies and roles, with D1 for sign-in data only) got a real business database: Neon Postgres. Stockroom's sales history arrives as a messy spreadsheet. I loaded it as it is, took it through first, second and third normal form with numbered migrations, and put three read-only tools, one resource and one prompt on top so Claude and ChatGPT can explain the design and answer sales questions from it. The old KV notes tools are gone.

All numbers below come from the demo company `demo-org` in the Neon database I developed against.

## 1. The flat spreadsheet and its anomalies

`staging.flat_sales` (migration `0001`) has one row per order line, 12 rows in total across 8 orders. Every row repeats the customer's name, email and city and the product's name, category and price. It has no primary key and no foreign key, like a spreadsheet.

**Update anomaly.** Amina Khan moved, and only some of her rows were changed:

| customer | city | rows |
|---|---|---|
| Amina Khan | Islamabad | 2 |
| Amina Khan | Lahore | 3 |

The spreadsheet now holds two cities for one person. Changing the city on one row (I tried it inside a transaction I rolled back, using order 1007) leaves three different cities (Islamabad 2, Lahore 2, Rawalpindi 1). One fact is stored in five places, so every edit must hit all five. This is also why the spreadsheet counts four customers by city when there are only three (see `compare_designs` below).

The same thing happens to the A4 Copy Paper. Its price is 4.50 on three rows and 4.80 on two, and its category is `Paper` on four rows but `Stationery > Paper` on one.

**Insert anomaly.** I cannot record a new customer who has not ordered yet. Inserting a customer row without a product fails:

```
null value in column "product_name" of relation "flat_sales" violates not-null constraint
```

A customer (or a product) only exists as part of a sale line. To add one I would have to invent a fake order.

**Delete anomaly.** The Stapler appears on two rows, orders 1003 and 1005. Deleting those two orders (again in a rolled-back transaction) leaves 0 rows for the Stapler, so its name, category and price (12.00) vanish from the data along with the orders. Removing an order should not remove a product.

## 2. First normal form (`0002_first_normal_form.sql`)

**Rule.** Every cell holds one value, and every row has a key.

**What breaks it.** In row 1006, `product_name` is `Gel Pen (blue, box of 12), Desk Organizer` and `category_name` is `Writing, Office`: a list in a cell. Also, no column set identifies a row.

**Fix.** `staging.sales_1nf` has one row per order line and the key `(org_id, order_id, line_no)`. The 1006 row became two lines (12 rows in, 13 rows out).

- The product name itself contains a comma (`Gel Pen (blue, box of 12)`), so a split on commas would cut it in the wrong place. The split is written out by hand.
- **Assumption:** the spreadsheet gave one quantity (6) and one price (5.00) for both products. I gave each product quantity 6 and its catalog price (3.20 and 8.75).
- Customer, product and category details are still repeated. That is allowed in 1NF.

## 3. Second normal form (`0003_second_normal_form.sql`)

**Rule.** In a table with a composite key, every other column depends on the whole key.

**What breaks it.** In `sales_1nf` the key is `(org_id, order_id, line_no)`.
- `customer_name`, `customer_email`, `customer_city` and `ordered_at` depend on the order alone, so they depend on part of the key.
- `product_name`, `category_name` and the catalog price describe the product, not the line.

**Fix.** Four tables, each with `org_id` first in its key and in every foreign key: `customers_2nf`, `products_2nf`, `orders_2nf` and `order_items_2nf`.

Where the spreadsheet disagreed with itself, one value had to be chosen:

| Fact | Rule | Result |
|---|---|---|
| Customer's city | the value on the most recent line | Amina Khan: Lahore (her latest order, 1007, says Lahore) |
| Product's catalog price | the most recent line | A4 Copy Paper: 4.80 |
| Product's category | the most frequent spelling | A4 Copy Paper: `Paper` |

Order lines keep the price that was paid, so history is not rewritten. The migration checks the counts (3 customers, 8 orders, 4 products, 13 lines) and that the total of `quantity × unit_price` is unchanged.

## 4. Third normal form (`0004_third_normal_form.sql`)

**Rule.** No column depends on another non-key column. Each fact is stored once, in the table about the thing it describes.

**What breaks it.** In `products_2nf`, `product_id` determines `category`, and the category is a thing of its own. A rename or typo (`Paper` and `Stationery > Paper`) must be fixed in many rows, and a category with no products has nowhere to live.

**Fix.** The final five tables, in the `public` schema: `customers`, `categories`, `products`, `orders`, `order_items`. The staging tables stay as the record of the walk through the normal forms.

| Table | Rows | Key |
|---|---|---|
| `customers` | 3 | `(org_id, customer_id)` |
| `categories` | 3 | `(org_id, category_id)` |
| `products` | 4 | `(org_id, product_id)` |
| `orders` | 8 | `(org_id, order_id)` |
| `order_items` | 13 | `(org_id, order_id, line_no)` |

Every foreign key includes `org_id`, so a row cannot point at another company's row. There are `NOT NULL`, `CHECK` (quantity above zero, prices not negative) and `UNIQUE` constraints (customer email, category name and product name, each per company).

### The copy kept on purpose

`order_items.unit_price` is a copy, and it breaks 3NF deliberately. It is the price paid on that line. If invoices read the price from `products.catalog_price`, last year's invoices would change whenever the catalog price rises. Example: the copy paper was sold at 4.50 on orders 1001, 1002 and 1003, and at 4.80 on 1005 and 1008. The catalog price today is 4.80, and the old lines still show 4.50.

### Checks after applying the migrations

- No orphan foreign keys: 0 in each of the four relationships.
- All 13 order lines have the same quantity and price as in `sales_1nf`.
- Total of `quantity × unit_price`: 1342.20 in the source and in `order_items`.

## 5. Entity relationship diagram

```mermaid
erDiagram
  customers  ||--o{ orders      : "places"
  orders     ||--|{ order_items : "contains"
  products   ||--o{ order_items : "sold as"
  categories ||--o{ products    : "groups"

  customers {
    text org_id PK
    int customer_id PK
    text customer_name
    text customer_email "unique per org"
    text customer_city
  }
  categories {
    text org_id PK
    int category_id PK
    text category_name "unique per org"
  }
  products {
    text org_id PK
    int product_id PK
    text product_name "unique per org"
    int category_id FK
    numeric catalog_price
  }
  orders {
    text org_id PK
    text order_id PK
    int customer_id FK
    timestamp order_date
  }
  order_items {
    text org_id PK
    text order_id PK, FK
    int line_no PK
    int product_id FK
    int quantity
    numeric unit_price "price paid, a copy on purpose"
  }
```

Every foreign key is a composite key that starts with `org_id`, for example `(org_id, customer_id)` in `orders`.

## 6. Seeding my own company

`npm run db:seed -- <my-company-id>` copies the `demo-org` rows into my company with the same ids and relationships: the five final tables, and also the spreadsheet rows of `staging.flat_sales`, which the `compare_designs` tool reads for the signed-in company. It can be run again safely: rows that are already there are skipped, and it stops without changing anything if my company already has different rows with the same ids.

## 7. What the server offers on top of the database

All three tools only read. None takes SQL, a table name as free text, a company or a user: the model can only pick a value from a fixed list (and, for four questions, a row limit from 1 to 20). Each statement is fixed SQL with parameters, written in `src/sales-queries.ts`.

- **`describe_schema`**: the tables, their columns, keys and constraints (read from Postgres itself) and how many rows my company has in each. It can describe one table or all six (the five final tables and `flat_sales`).
- **`answer_business_question`**: one of ten named questions: `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `orders_per_customer`, `price_changes`, `slowest_products` and `recent_orders`. Revenue is `quantity × unit_price`, the price paid, not today's catalog price.
- **`compare_designs`**: runs `revenue_by_category`, `revenue_by_customer`, `revenue_by_product` or `customers_by_city` on the spreadsheet and on the normalized tables, and reports labels found in only one design, the difference in totals and why they differ. For example, the spreadsheet totals 1300.50 and the normalized tables 1342.20. The 41.70 difference is the order 1006 row: the spreadsheet counts it as 6 × 5.00 = 30.00, while split into two lines it is 6 × 3.20 + 6 × 8.75 = 71.70. That 71.70 rests on the assumption in section 2, so the spreadsheet's figure is not "wrong", it just cannot be split by product.
- **`list_company_members`** (from step 4) still works as before and is admin-only.
- **Resource `sales://schema`**: the design in words (tables, keys, what revenue means, which tool answers what), the same for every company and holding no company data.
- **Prompt `explore_sales`**: walks the model through the schema and a few questions, with an optional focus on revenue, customers or products.

The sales tools were rewritten from the Step 04 notes tools: the notes tools, the notes resources and the `NOTES` KV binding are removed.

## 8. Keeping companies apart

- **Where the company comes from:** the verified sign-in token (the `urn:learn-mcp:org_id` claim, set when the user connected). The member table in D1 is re-read on every request, so removing or demoting someone takes effect on their next call. No tool takes a company or a user as input.
- **In the database:** every statement filters on `org_id = $1` (the verified company) in its `WHERE` and in every `JOIN`, and every key and foreign key includes `org_id`. The statements run in a `READ ONLY` transaction with a 5 second timeout, so even a mistake in one could not change data. Row-level security, which makes the database itself refuse other companies' rows, comes in step 6.
- **Tests that prove it** (`test/db/tenant-isolation.test.ts`, `test/db/integrity.test.ts`): three companies share one database (`org-alpha` with the demo data, `org-beta` with the same data but a renamed first customer, `org-empty` with none). Every tool call made as alpha never contains beta's customer, beta sees its own, totals are not added across companies, an empty company gets empty answers, and extra `orgId` or `sql` arguments are ignored. The database also refuses an order line that points at another company's product or customer.

## 9. How I tested and how to run it

**Tests.** `npm test` runs 138 tests in 11 files, in the Workers runtime. The database tests run against a database the test run owns: before the tests start, `test/global-setup.ts` creates a new database named `step05_test_<random>` on the same Neon project, applies the four migrations with the real runner, loads two test companies with the real seed script, and drops the database at the end. Nothing in my own branches is read or changed. They check the migrations on a fresh database, the seed script (including a second run that adds nothing), foreign keys and constraints, historical prices, all three tools with exact values, and the company isolation above.

**Tested in Claude and ChatGPT.** I tested the deployed MCP server in both ChatGPT and Claude, signing in with OAuth. In both clients:

- `describe_schema` worked.
- `answer_business_question` worked.
- `compare_designs` worked.

**Run it.**

1. `npm install`, then copy `.dev.vars.example` to `.dev.vars` and fill in `BETTER_AUTH_SECRET` and `DATABASE_URL` (the pooled Neon connection string). Never commit `.dev.vars`.
2. `npm run db:migrate` applies the numbered files in `db/migrations/` once each and records them in `schema_migrations`. It stops if an applied file was edited.
3. Sign up at `/sign-in` (this creates my company), find its id with `npx wrangler d1 execute learn-mcp-step-05-auth --local --command "SELECT id, name FROM organization"`, then `npm run db:seed -- <that id>`.
4. `npm run dev` runs the server locally, and `npm test` and `npm run typecheck` check it.
5. To deploy: set the two secrets with `npx wrangler secret put BETTER_AUTH_SECRET` and `npx wrangler secret put DATABASE_URL`, then `npm run deploy`. A deployed server uses its own D1 database, so my company has a different id there, and the seed script must be run again for it.

## Practice answers

Practice: 1 _, 2 _, 3 _, 4 _, 5 _, 6 _, 7 _, 8 _, 9 _, 10 _, 11 _, 12 _, 13 _, 14 _, 15 _

## Reflection

- In this step, I learned how to normalize a database and how it helps reduce duplicate and inconsistent data.
- I also learned how to build a secure MCP server with authentication, answer business questions using SQL, and keep each company's data separate.
- Finally, I deployed the project, tested it successfully with both ChatGPT and Claude, and gained hands-on experience with migrations, seeding, and MCP integration.
