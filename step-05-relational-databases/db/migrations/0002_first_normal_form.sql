-- 0002: first normal form (1NF).
--
-- The rule: every cell holds ONE value, and every row can be told apart by a key.
--
-- staging.flat_sales breaks both parts:
--   1. Order 1006 has two products typed into one cell ('Gel Pen ..., Desk Organizer')
--      and two categories in another ('Writing, Office'): a list, not a value.
--   2. No column, or set of columns, identifies a row. Nothing stops the same line
--      from being entered twice.
--
-- staging.sales_1nf fixes both: one row per order line, with the key
-- (org_id, order_id, line_no). staging.flat_sales is left exactly as it is, so the
-- two can be compared. The customer, product and category details are STILL repeated
-- on every line. That is allowed in 1NF; second and third normal form remove it later.

CREATE TABLE staging.sales_1nf (
  org_id         TEXT      NOT NULL,
  order_id       TEXT      NOT NULL,
  line_no        INTEGER   NOT NULL,
  customer_name  TEXT      NOT NULL,
  customer_email TEXT      NOT NULL,
  customer_city  TEXT      NOT NULL,
  product_name   TEXT      NOT NULL,
  category_name  TEXT      NOT NULL,
  quantity       INTEGER   NOT NULL,
  unit_price     NUMERIC   NOT NULL,
  ordered_at     TIMESTAMP NOT NULL,
  PRIMARY KEY (org_id, order_id, line_no)
);

-- A row is a "list row" when its category cell holds more than one category.
-- (Product names may contain commas, such as 'Gel Pen (blue, box of 12)', so the
-- product cell cannot be split on commas. The split is written out by hand below.)
--
-- ASSUMPTION for the split: the spreadsheet gave one quantity (6) and one price (5.00)
-- for both products, so it cannot say what each product cost. We give each product the
-- quantity on the row and its own catalog price from the other rows (3.20 and 8.75).
-- A real client would be asked; the choice is recorded here so it is not silent.
WITH list_split (product_cell, product_name, category_name, unit_price) AS (
  VALUES
    ('Gel Pen (blue, box of 12), Desk Organizer', 'Gel Pen (blue, box of 12)', 'Writing', 3.20),
    ('Gel Pen (blue, box of 12), Desk Organizer', 'Desk Organizer',            'Office',  8.75)
),
single_lines AS (
  SELECT org_id, order_id, customer_name, customer_email, customer_city,
         product_name, category_name, quantity, unit_price, ordered_at
  FROM staging.flat_sales
  WHERE category_name NOT LIKE '%, %'
),
split_lines AS (
  SELECT f.org_id, f.order_id, f.customer_name, f.customer_email, f.customer_city,
         s.product_name, s.category_name, f.quantity, s.unit_price, f.ordered_at
  FROM staging.flat_sales f
  JOIN list_split s ON s.product_cell = f.product_name
  WHERE f.category_name LIKE '%, %'
),
all_lines AS (
  SELECT * FROM single_lines
  UNION ALL
  SELECT * FROM split_lines
)
INSERT INTO staging.sales_1nf
  (org_id, order_id, line_no, customer_name, customer_email, customer_city,
   product_name, category_name, quantity, unit_price, ordered_at)
SELECT org_id, order_id,
       -- The spreadsheet has no line order, so lines are numbered 1, 2, ... within
       -- each order by product name, which gives the same numbers on every run.
       ROW_NUMBER() OVER (PARTITION BY org_id, order_id ORDER BY product_name)::INTEGER,
       customer_name, customer_email, customer_city,
       product_name, category_name, quantity, unit_price, ordered_at
FROM all_lines;

-- Safety check, inside the same transaction as the migration: if a list row had no
-- hand-written split above, it would have been dropped silently. Fail instead, so the
-- runner rolls everything back.
DO $$
DECLARE
  expected INTEGER;
  actual   INTEGER;
BEGIN
  SELECT count(*) FILTER (WHERE category_name NOT LIKE '%, %')
         + 2 * count(*) FILTER (WHERE category_name LIKE '%, %')
    INTO expected
    FROM staging.flat_sales;
  SELECT count(*) INTO actual FROM staging.sales_1nf;
  IF actual <> expected THEN
    RAISE EXCEPTION '1NF load lost rows: expected %, loaded %', expected, actual;
  END IF;
  IF EXISTS (SELECT 1 FROM staging.sales_1nf WHERE category_name LIKE '%, %') THEN
    RAISE EXCEPTION '1NF load still has a cell holding more than one value';
  END IF;
END $$;
