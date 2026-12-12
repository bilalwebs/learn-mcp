-- 0003: second normal form (2NF).
--
-- The rule: in a table with a composite key, every other column must depend on the
-- WHOLE key, not on part of it.
--
-- staging.sales_1nf has the key (org_id, order_id, line_no). Two groups of columns
-- depend on only part of it:
--   - customer_name, customer_email, customer_city and ordered_at describe the ORDER
--     (they are the same on every line of an order), so they depend on
--     (org_id, order_id) alone.
--   - product_name, category_name and the catalog price describe the PRODUCT, not the
--     line it was sold on.
-- So each group moves into its own table, and what stays on the order line is only
-- what belongs to that one line: its product, quantity and the price paid.
--
-- Every table keeps org_id first in its key, and every foreign key includes org_id,
-- so a row can never point at another company's row.
--
-- staging.sales_1nf is left unchanged. Category stays inside products for now: it is
-- a fact about a category, not a product, and third normal form moves it out.
--
-- HOW THE ONE-VALUE-PER-ENTITY CHOICES ARE MADE (the spreadsheet disagrees with itself):
--   - A customer is identified by email within a company.
--   - A product is identified by name within a company.
--   - Facts that change over time (the customer's city, the product's catalog price)
--     take the value from the most recent line (ordered_at, then order_id, then line_no).
--   - A label (the product's category) takes its most frequent spelling, because a
--     one-off variant such as 'Stationery > Paper' is a typing difference, not news.
--   - Ids are numbers 1, 2, 3... per company, assigned in alphabetical order of the
--     email or name, so they are the same on every run.
-- The price actually paid stays on each order line, so a later catalog price change
-- never rewrites history.

CREATE TABLE staging.customers_2nf (
  org_id         TEXT    NOT NULL,
  customer_id    INTEGER NOT NULL,
  customer_name  TEXT    NOT NULL,
  customer_email TEXT    NOT NULL,
  customer_city  TEXT    NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, customer_email)
);

CREATE TABLE staging.products_2nf (
  org_id        TEXT    NOT NULL,
  product_id    INTEGER NOT NULL,
  product_name  TEXT    NOT NULL,
  category      TEXT    NOT NULL,
  product_price NUMERIC NOT NULL CHECK (product_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, product_name)
);

CREATE TABLE staging.orders_2nf (
  org_id      TEXT      NOT NULL,
  order_id    TEXT      NOT NULL,
  customer_id INTEGER   NOT NULL,
  order_date  TIMESTAMP NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES staging.customers_2nf (org_id, customer_id)
);

CREATE TABLE staging.order_items_2nf (
  org_id     TEXT    NOT NULL,
  order_id   TEXT    NOT NULL,
  line_no    INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  quantity   INTEGER NOT NULL CHECK (quantity > 0),
  -- The price paid on this line. It is a copy on purpose: it must not change when
  -- products_2nf.product_price changes.
  unit_price NUMERIC NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id)   REFERENCES staging.orders_2nf   (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES staging.products_2nf (org_id, product_id)
);

-- ---- Load, parents before children so the foreign keys are satisfied ----

INSERT INTO staging.customers_2nf (org_id, customer_id, customer_name, customer_email, customer_city)
SELECT org_id,
       ROW_NUMBER() OVER (PARTITION BY org_id ORDER BY customer_email)::INTEGER,
       customer_name, customer_email, customer_city
FROM (
  SELECT DISTINCT ON (org_id, customer_email)
         org_id, customer_email, customer_name, customer_city
  FROM staging.sales_1nf
  ORDER BY org_id, customer_email, ordered_at DESC, order_id DESC, line_no DESC
) AS latest_customer;

WITH latest_price AS (
  SELECT DISTINCT ON (org_id, product_name)
         org_id, product_name, unit_price AS product_price
  FROM staging.sales_1nf
  ORDER BY org_id, product_name, ordered_at DESC, order_id DESC, line_no DESC
),
common_category AS (
  SELECT DISTINCT ON (org_id, product_name)
         org_id, product_name, category_name
  FROM (
    SELECT org_id, product_name, category_name, count(*) AS uses
    FROM staging.sales_1nf
    GROUP BY org_id, product_name, category_name
  ) AS counted
  ORDER BY org_id, product_name, uses DESC, category_name
)
INSERT INTO staging.products_2nf (org_id, product_id, product_name, category, product_price)
SELECT p.org_id,
       ROW_NUMBER() OVER (PARTITION BY p.org_id ORDER BY p.product_name)::INTEGER,
       p.product_name, c.category_name, p.product_price
FROM latest_price p
JOIN common_category c ON c.org_id = p.org_id AND c.product_name = p.product_name;

-- DISTINCT collapses the repeated lines of an order into one row. If an order had two
-- different customers or dates in the spreadsheet, two rows would reach the primary
-- key and this statement (and the whole migration) would fail instead of guessing.
INSERT INTO staging.orders_2nf (org_id, order_id, customer_id, order_date)
SELECT DISTINCT s.org_id, s.order_id, c.customer_id, s.ordered_at
FROM staging.sales_1nf s
JOIN staging.customers_2nf c
  ON c.org_id = s.org_id AND c.customer_email = s.customer_email;

INSERT INTO staging.order_items_2nf (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT s.org_id, s.order_id, s.line_no, p.product_id, s.quantity, s.unit_price
FROM staging.sales_1nf s
JOIN staging.products_2nf p
  ON p.org_id = s.org_id AND p.product_name = s.product_name;

-- ---- Verification, in the same transaction as the migration ----
-- Any failed check raises an error, the runner rolls everything back, and the
-- migration is not recorded as applied.
DO $$
DECLARE
  expected_customers INTEGER;
  expected_orders    INTEGER;
  expected_products  INTEGER;
  expected_items     INTEGER;
  source_total       NUMERIC;
  items_total        NUMERIC;
BEGIN
  SELECT count(DISTINCT (org_id, customer_email)) INTO expected_customers FROM staging.sales_1nf;
  SELECT count(DISTINCT (org_id, order_id))       INTO expected_orders    FROM staging.sales_1nf;
  SELECT count(DISTINCT (org_id, product_name))   INTO expected_products  FROM staging.sales_1nf;
  SELECT count(*)                                 INTO expected_items     FROM staging.sales_1nf;

  IF (SELECT count(*) FROM staging.customers_2nf) <> expected_customers THEN
    RAISE EXCEPTION '2NF: customers lost or invented (expected %, got %)',
      expected_customers, (SELECT count(*) FROM staging.customers_2nf);
  END IF;
  IF (SELECT count(*) FROM staging.orders_2nf) <> expected_orders THEN
    RAISE EXCEPTION '2NF: orders lost or invented (expected %, got %)',
      expected_orders, (SELECT count(*) FROM staging.orders_2nf);
  END IF;
  IF (SELECT count(*) FROM staging.products_2nf) <> expected_products THEN
    RAISE EXCEPTION '2NF: products lost or invented (expected %, got %)',
      expected_products, (SELECT count(*) FROM staging.products_2nf);
  END IF;
  IF (SELECT count(*) FROM staging.order_items_2nf) <> expected_items THEN
    RAISE EXCEPTION '2NF: order lines lost (expected %, got %)',
      expected_items, (SELECT count(*) FROM staging.order_items_2nf);
  END IF;

  -- Historical prices survived: what was paid, in total, is unchanged.
  SELECT sum(quantity * unit_price) INTO source_total FROM staging.sales_1nf;
  SELECT sum(quantity * unit_price) INTO items_total  FROM staging.order_items_2nf;
  IF source_total IS DISTINCT FROM items_total THEN
    RAISE EXCEPTION '2NF: order line totals changed (was %, now %)', source_total, items_total;
  END IF;

  -- Each order line still points at the product it was sold as.
  IF EXISTS (
    SELECT 1
    FROM staging.sales_1nf s
    JOIN staging.order_items_2nf i
      ON i.org_id = s.org_id AND i.order_id = s.order_id AND i.line_no = s.line_no
    JOIN staging.products_2nf p
      ON p.org_id = i.org_id AND p.product_id = i.product_id
    WHERE p.product_name <> s.product_name
  ) THEN
    RAISE EXCEPTION '2NF: an order line points at the wrong product';
  END IF;
END $$;
