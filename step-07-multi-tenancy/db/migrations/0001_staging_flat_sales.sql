-- 0001: the messy spreadsheet we start from.
--
-- staging.flat_sales is one row per order line, exactly as a distributor might keep
-- it in a spreadsheet. It is NOT a good design, on purpose. Later migrations move
-- this data into customers, categories, products, orders and order_items (1NF, 2NF,
-- 3NF), and compare_designs will show why the flat table causes problems.
--
-- What is repeated on purpose, so each problem can be shown with a query:
--   - the customer's name, email and city on every line of every order
--   - the product's name, category and price on every line that sells it
--   - one customer whose city differs between rows (an update anomaly that has
--     already happened: she moved and only some rows were changed)
--   - one row that holds two products in one cell (breaks first normal form)
--
-- There is deliberately no primary key and no foreign key: a spreadsheet has none.
-- Every row carries org_id (the company, from step 4), so even this table is
-- scoped to one company.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  org_id         TEXT      NOT NULL,
  order_id       TEXT      NOT NULL,
  customer_name  TEXT      NOT NULL,
  customer_email TEXT      NOT NULL,
  customer_city  TEXT      NOT NULL,
  product_name   TEXT      NOT NULL,
  category_name  TEXT      NOT NULL,
  quantity       INTEGER   NOT NULL,
  unit_price     NUMERIC   NOT NULL,
  ordered_at     TIMESTAMP NOT NULL
);

-- Demo company 'demo-org'. Prices are in US dollars.
INSERT INTO staging.flat_sales
  (org_id, order_id, customer_name, customer_email, customer_city, product_name, category_name, quantity, unit_price, ordered_at)
VALUES
  -- Order 1001: Amina Khan orders two products.
  ('demo-org', '1001', 'Amina Khan',   'amina@khanstationers.example', 'Lahore',  'A4 Copy Paper (500 sheets)', 'Paper',      20,  4.50, '2026-01-12 10:15:00'),
  ('demo-org', '1001', 'Amina Khan',   'amina@khanstationers.example', 'Lahore',  'Gel Pen (blue, box of 12)',  'Writing',    10,  3.20, '2026-01-12 10:15:00'),

  -- Order 1002: Bilal Traders. Same product as above, same name and category repeated.
  ('demo-org', '1002', 'Bilal Traders', 'orders@bilaltraders.example', 'Karachi', 'A4 Copy Paper (500 sheets)', 'Paper',      50,  4.50, '2026-02-03 14:40:00'),

  -- Order 1003: Amina again. Her city is now 'Islamabad' on this row only.
  ('demo-org', '1003', 'Amina Khan',   'amina@khanstationers.example', 'Islamabad', 'Stapler (heavy duty)',      'Office',      5, 12.00, '2026-03-18 09:05:00'),
  ('demo-org', '1003', 'Amina Khan',   'amina@khanstationers.example', 'Islamabad', 'A4 Copy Paper (500 sheets)', 'Paper',     15,  4.50, '2026-03-18 09:05:00'),

  -- Order 1004: Sana Retail.
  ('demo-org', '1004', 'Sana Retail',  'buying@sanaretail.example',    'Lahore',  'Gel Pen (blue, box of 12)',  'Writing',    40,  3.20, '2026-04-22 16:30:00'),
  ('demo-org', '1004', 'Sana Retail',  'buying@sanaretail.example',    'Lahore',  'Desk Organizer',             'Office',     12,  8.75, '2026-04-22 16:30:00'),

  -- Order 1005: the catalog price of the copy paper has risen to 4.80 by now.
  ('demo-org', '1005', 'Bilal Traders', 'orders@bilaltraders.example', 'Karachi', 'A4 Copy Paper (500 sheets)', 'Paper',      30,  4.80, '2026-06-09 11:00:00'),
  ('demo-org', '1005', 'Bilal Traders', 'orders@bilaltraders.example', 'Karachi', 'Stapler (heavy duty)',      'Office',      8, 12.00, '2026-06-09 11:00:00'),

  -- Order 1006: two products typed into ONE cell, with one quantity and one price.
  -- This breaks first normal form: the cell holds a list, not a single value.
  ('demo-org', '1006', 'Sana Retail',  'buying@sanaretail.example',    'Lahore',  'Gel Pen (blue, box of 12), Desk Organizer', 'Writing, Office', 6, 5.00, '2026-08-14 13:20:00'),

  -- Order 1007: Amina again, with her old city 'Lahore' still on this row.
  ('demo-org', '1007', 'Amina Khan',   'amina@khanstationers.example', 'Lahore',  'Desk Organizer',             'Office',      4,  8.75, '2026-10-02 10:45:00'),

  -- Order 1008: Bilal Traders. The category was typed differently ('Stationery > Paper').
  ('demo-org', '1008', 'Bilal Traders', 'orders@bilaltraders.example', 'Karachi', 'A4 Copy Paper (500 sheets)', 'Stationery > Paper', 60, 4.80, '2026-11-20 15:10:00');
