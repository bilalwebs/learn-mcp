-- 0004: third normal form (3NF), and the final design.
--
-- The rule: no column may depend on another NON-key column. Every fact is stored once,
-- in the table about the thing it describes.
--
-- staging.products_2nf breaks it with a transitive dependency:
--   product_id -> category -> (everything about that category)
-- The category is a thing of its own. Spelled out on every product, a rename or a
-- typo has to be fixed in many rows, and a category with no products has nowhere to
-- live. So categories get their own table, and a product points to one by id.
--
-- This migration ends with the five final tables, in the default (public) schema,
-- apart from the staging schema that holds the spreadsheet and the steps on the way:
--   customers, categories, products, orders, order_items
-- Their data comes from the 2NF tables, with the same ids, so nothing that referred
-- to a customer, product or order changes meaning. The staging tables are kept as the
-- record of the walk through the normal forms, and are never read by the tools'
-- business queries except by compare_designs.
--
-- Every primary key starts with org_id, and every foreign key includes it, so no row
-- can point at another company's row. (Row-level security, which makes the database
-- itself refuse such access, comes in step 6.)
--
-- order_items.unit_price is a copy on purpose and breaks 3NF deliberately: it is the
-- price paid on that line and must not change when products.catalog_price does.

CREATE TABLE public.customers (
  org_id         TEXT    NOT NULL,
  customer_id    INTEGER NOT NULL,
  customer_name  TEXT    NOT NULL,
  customer_email TEXT    NOT NULL,
  customer_city  TEXT    NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, customer_email)
);

CREATE TABLE public.categories (
  org_id        TEXT    NOT NULL,
  category_id   INTEGER NOT NULL,
  category_name TEXT    NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, category_name)
);

CREATE TABLE public.products (
  org_id        TEXT    NOT NULL,
  product_id    INTEGER NOT NULL,
  product_name  TEXT    NOT NULL,
  category_id   INTEGER NOT NULL,
  catalog_price NUMERIC NOT NULL CHECK (catalog_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, product_name),
  FOREIGN KEY (org_id, category_id) REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE public.orders (
  org_id      TEXT      NOT NULL,
  order_id    TEXT      NOT NULL,
  customer_id INTEGER   NOT NULL,
  order_date  TIMESTAMP NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE public.order_items (
  org_id     TEXT    NOT NULL,
  order_id   TEXT    NOT NULL,
  line_no    INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  quantity   INTEGER NOT NULL CHECK (quantity > 0),
  -- The price paid on this line, kept on purpose (see the top of this file).
  unit_price NUMERIC NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id)   REFERENCES public.orders   (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);

-- Foreign keys do not create indexes in Postgres. These make joins and deletes on the
-- referencing side fast.
CREATE INDEX orders_customer_idx      ON public.orders      (org_id, customer_id);
CREATE INDEX products_category_idx    ON public.products    (org_id, category_id);
CREATE INDEX order_items_product_idx  ON public.order_items (org_id, product_id);

-- ---- Load, parents before children so the foreign keys are satisfied ----

INSERT INTO public.customers (org_id, customer_id, customer_name, customer_email, customer_city)
SELECT org_id, customer_id, customer_name, customer_email, customer_city
FROM staging.customers_2nf;

-- One row per distinct category in each company. Ids are 1, 2, 3... per company in
-- alphabetical order of the name, so they are the same on every run.
INSERT INTO public.categories (org_id, category_id, category_name)
SELECT org_id,
       ROW_NUMBER() OVER (PARTITION BY org_id ORDER BY category)::INTEGER,
       category
FROM (SELECT DISTINCT org_id, category FROM staging.products_2nf) AS distinct_categories;

-- Products keep their ids from products_2nf. The category text becomes a category id.
INSERT INTO public.products (org_id, product_id, product_name, category_id, catalog_price)
SELECT p.org_id, p.product_id, p.product_name, c.category_id, p.product_price
FROM staging.products_2nf p
JOIN public.categories c
  ON c.org_id = p.org_id AND c.category_name = p.category;

INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
SELECT org_id, order_id, customer_id, order_date
FROM staging.orders_2nf;

-- unit_price is copied as it is: historical prices are not recomputed from the catalog.
INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT org_id, order_id, line_no, product_id, quantity, unit_price
FROM staging.order_items_2nf;

-- ---- Verification, in the same transaction as the migration ----
-- Any failed check raises an error, the runner rolls everything back, and the
-- migration is not recorded as applied.
DO $$
DECLARE
  expected_categories INTEGER;
  source_total        NUMERIC;
  final_total         NUMERIC;
BEGIN
  -- No rows lost (or invented).
  IF (SELECT count(*) FROM public.customers) <> (SELECT count(*) FROM staging.customers_2nf) THEN
    RAISE EXCEPTION '3NF: customers lost or invented (expected %, got %)',
      (SELECT count(*) FROM staging.customers_2nf), (SELECT count(*) FROM public.customers);
  END IF;

  SELECT count(DISTINCT (org_id, category)) INTO expected_categories FROM staging.products_2nf;
  IF (SELECT count(*) FROM public.categories) <> expected_categories THEN
    RAISE EXCEPTION '3NF: categories lost or invented (expected %, got %)',
      expected_categories, (SELECT count(*) FROM public.categories);
  END IF;

  IF (SELECT count(*) FROM public.products) <> (SELECT count(*) FROM staging.products_2nf) THEN
    RAISE EXCEPTION '3NF: products lost (expected %, got %)',
      (SELECT count(*) FROM staging.products_2nf), (SELECT count(*) FROM public.products);
  END IF;

  IF (SELECT count(*) FROM public.orders) <> (SELECT count(*) FROM staging.orders_2nf) THEN
    RAISE EXCEPTION '3NF: orders lost (expected %, got %)',
      (SELECT count(*) FROM staging.orders_2nf), (SELECT count(*) FROM public.orders);
  END IF;

  -- The 13 order lines of the 1NF data are the reference for the line count.
  IF (SELECT count(*) FROM public.order_items) <> (SELECT count(*) FROM staging.sales_1nf) THEN
    RAISE EXCEPTION '3NF: order lines lost (expected %, got %)',
      (SELECT count(*) FROM staging.sales_1nf), (SELECT count(*) FROM public.order_items);
  END IF;

  -- Foreign keys are valid. The constraints already enforce this; the explicit checks
  -- give a clear message and still work if a constraint were ever dropped.
  IF EXISTS (
    SELECT 1 FROM public.products p
    LEFT JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE c.category_id IS NULL
  ) THEN
    RAISE EXCEPTION '3NF: a product points at a category that does not exist';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.orders o
    LEFT JOIN public.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    WHERE c.customer_id IS NULL
  ) THEN
    RAISE EXCEPTION '3NF: an order points at a customer that does not exist';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.order_items i
    LEFT JOIN public.orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
    WHERE o.order_id IS NULL
  ) THEN
    RAISE EXCEPTION '3NF: an order line points at an order that does not exist';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.order_items i
    LEFT JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
    WHERE p.product_id IS NULL
  ) THEN
    RAISE EXCEPTION '3NF: an order line points at a product that does not exist';
  END IF;

  -- No fact changed on the way: every product keeps its name, price and category name,
  -- and every order keeps its customer and date.
  IF EXISTS (
    SELECT 1
    FROM staging.products_2nf o
    LEFT JOIN public.products n
      ON n.org_id = o.org_id AND n.product_id = o.product_id
    LEFT JOIN public.categories c
      ON c.org_id = n.org_id AND c.category_id = n.category_id
    WHERE n.product_id IS NULL
       OR n.product_name  <> o.product_name
       OR n.catalog_price <> o.product_price
       OR c.category_name <> o.category
  ) THEN
    RAISE EXCEPTION '3NF: a product changed or was lost';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM staging.orders_2nf o
    LEFT JOIN public.orders n
      ON n.org_id = o.org_id AND n.order_id = o.order_id
    WHERE n.order_id IS NULL
       OR n.customer_id <> o.customer_id
       OR n.order_date  <> o.order_date
  ) THEN
    RAISE EXCEPTION '3NF: an order changed or was lost';
  END IF;

  -- Historical prices and quantities survived on every line, and totals are unchanged:
  -- the 1NF data, the 2NF tables and the final tables all add up to the same amount.
  IF EXISTS (
    SELECT 1
    FROM staging.sales_1nf s
    LEFT JOIN public.order_items i
      ON i.org_id = s.org_id AND i.order_id = s.order_id AND i.line_no = s.line_no
    WHERE i.line_no IS NULL
       OR i.unit_price <> s.unit_price
       OR i.quantity   <> s.quantity
  ) THEN
    RAISE EXCEPTION '3NF: an order line lost its quantity or historical price';
  END IF;

  SELECT sum(quantity * unit_price) INTO source_total FROM staging.sales_1nf;
  SELECT sum(quantity * unit_price) INTO final_total  FROM public.order_items;
  IF source_total IS DISTINCT FROM final_total THEN
    RAISE EXCEPTION '3NF: order line totals changed (was %, now %)', source_total, final_total;
  END IF;
END $$;
