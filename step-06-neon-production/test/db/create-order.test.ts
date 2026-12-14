import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db/tenant";
import { INSERT_ORDER_SQL } from "../../src/sales-queries";
import { callToolAs } from "../helpers";
import { identityFor, pointAtTestDatabase, sql, testDb } from "./support";

// create_order against the real tables of the throwaway database. The tests need rows they
// can add to, so they use their own company, org-create-order, with its own customers and
// products, and remove every row of it afterwards. The demo companies are never written.
const ORG = "org-create-order";

interface Created {
  orderId: string;
  customerId: number;
  customer: string;
  lines: { lineNo: number; productId: number; product: string; quantity: number; unitPrice: number; lineTotal: number }[];
  total: number;
}

describe.skipIf(!testDb)("create_order against a real database", () => {
  let orgs: NonNullable<typeof testDb>["orgs"];

  beforeAll(async () => {
    orgs = pointAtTestDatabase().orgs;
    await sql("INSERT INTO public.categories (org_id, category_id, category_name) VALUES ($1, 1, 'Test')", [ORG]);
    await sql(
      `INSERT INTO public.products (org_id, product_id, product_name, category_id, catalog_price)
       VALUES ($1, 60, 'Test Widget', 1, 12.50), ($1, 61, 'Test Gadget', 1, 3.20)`,
      [ORG],
    );
    await sql(
      `INSERT INTO public.customers (org_id, customer_id, customer_name, customer_email, customer_city)
       VALUES ($1, 50, 'Create Test Customer', 'create@test.example', 'Lahore')`,
      [ORG],
    );
  });

  afterAll(async () => {
    if (!testDb) return;
    for (const table of ["order_items", "orders", "products", "customers", "categories"]) {
      await sql(`DELETE FROM public.${table} WHERE org_id = $1`, [ORG]);
    }
  });

  const create = (args: Record<string, unknown>, org = ORG) => callToolAs(identityFor(org), "create_order", args);
  const created = async (args: Record<string, unknown>): Promise<Created> => {
    const reply = await create(args);
    expect(reply.result?.isError, JSON.stringify(reply)).toBeUndefined();
    return reply.result!.structuredContent as unknown as Created;
  };
  const orderCount = async () => (await sql<{ n: number }>("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1", [ORG]))[0]!.n;

  describe("a valid order", () => {
    it("saves the order and its lines, priced from the catalog, and returns them", async () => {
      const order = await created({
        customerId: 50,
        items: [
          { productId: 60, quantity: 4 },
          { productId: 61, quantity: 10 },
        ],
      });
      expect(order.orderId).toMatch(/^ORD-[0-9A-F]{12}$/);
      expect(order.customer).toBe("Create Test Customer");
      expect(order.lines).toEqual([
        { lineNo: 1, productId: 60, product: "Test Widget", quantity: 4, unitPrice: 12.5, lineTotal: 50 },
        { lineNo: 2, productId: 61, product: "Test Gadget", quantity: 10, unitPrice: 3.2, lineTotal: 32 },
      ]);
      expect(order.total).toBe(82);

      const [header] = await sql<{ customer_id: number }>("SELECT customer_id FROM public.orders WHERE org_id = $1 AND order_id = $2", [ORG, order.orderId]);
      expect(header).toEqual({ customer_id: 50 });
      const items = await sql<{ line_no: number; product_id: number; quantity: number; unit_price: string }>(
        "SELECT line_no, product_id, quantity, unit_price::text FROM public.order_items WHERE org_id = $1 AND order_id = $2 ORDER BY line_no",
        [ORG, order.orderId],
      );
      expect(items).toEqual([
        { line_no: 1, product_id: 60, quantity: 4, unit_price: "12.50" },
        { line_no: 2, product_id: 61, quantity: 10, unit_price: "3.20" },
      ]);
    });

    it("keeps the price paid when the catalog price changes later", async () => {
      const order = await created({ customerId: 50, items: [{ productId: 60, quantity: 2 }] });
      await sql("UPDATE public.products SET catalog_price = 99 WHERE org_id = $1 AND product_id = 60", [ORG]);
      try {
        const [line] = await sql<{ unit_price: string }>("SELECT unit_price::text FROM public.order_items WHERE org_id = $1 AND order_id = $2", [ORG, order.orderId]);
        expect(line!.unit_price).toBe("12.50");
        // A new order is priced at the new catalog price.
        const later = await created({ customerId: 50, items: [{ productId: 60, quantity: 1 }] });
        expect(later.lines[0]!.unitPrice).toBe(99);
      } finally {
        await sql("UPDATE public.products SET catalog_price = 12.50 WHERE org_id = $1 AND product_id = 60", [ORG]);
      }
    });

    it("gives every order its own id", async () => {
      const a = await created({ customerId: 50, items: [{ productId: 61, quantity: 1 }] });
      const b = await created({ customerId: 50, items: [{ productId: 61, quantity: 1 }] });
      expect(a.orderId).not.toBe(b.orderId);
    });

    it("shows up in list_orders for that company, with the same total", async () => {
      const order = await created({ customerId: 50, items: [{ productId: 60, quantity: 3 }, { productId: 61, quantity: 5 }] });
      const reply = await callToolAs(identityFor(ORG), "list_orders", { customer: "create test", pageSize: 25 });
      const page = reply.result!.structuredContent as unknown as { orders: { orderId: string; total: number; lines: number }[] };
      expect(page.orders.find((o) => o.orderId === order.orderId)).toMatchObject({ lines: 2, total: order.total });
    });

    it("ignores a company, a price or an order id the model adds", async () => {
      const before = await orderCount();
      const alphaBefore = (await sql<{ n: number }>("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1", [orgs.alpha]))[0]!.n;
      const reply = await create({
        customerId: 50,
        orgId: orgs.alpha,
        orderId: "1001",
        items: [{ productId: 60, quantity: 1, unitPrice: 0.01 }],
      });
      expect(reply.result?.isError, JSON.stringify(reply)).toBeUndefined();
      const order = reply.result!.structuredContent as unknown as Created;
      expect(order.orderId).not.toBe("1001");
      expect(order.lines[0]!.unitPrice).toBe(12.5);
      expect(await orderCount()).toBe(before + 1);
      const alphaAfter = (await sql<{ n: number }>("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1", [orgs.alpha]))[0]!.n;
      expect(alphaAfter).toBe(alphaBefore);
    });
  });

  describe("an order that cannot be saved", () => {
    it("names the valid customers when the customer id is unknown, and saves nothing", async () => {
      const before = await orderCount();
      const reply = await create({ customerId: 999, items: [{ productId: 60, quantity: 1 }] });
      expect(reply.result?.isError).toBe(true);
      const text = reply.result!.content[0]!.text;
      expect(text).toContain("No customer with id 999");
      expect(text).toContain("50 = Create Test Customer");
      expect(text).toContain("Nothing was saved");
      expect(await orderCount()).toBe(before);
    });

    it("names the valid products when a product id is unknown, and saves nothing", async () => {
      const before = await orderCount();
      const reply = await create({ customerId: 50, items: [{ productId: 60, quantity: 1 }, { productId: 12345, quantity: 1 }] });
      expect(reply.result?.isError).toBe(true);
      const text = reply.result!.content[0]!.text;
      expect(text).toContain("No product with id 12345");
      expect(text).toContain("60 = Test Widget");
      expect(await orderCount()).toBe(before);
    });

    it("does not reveal another company's customers or products", async () => {
      // Customer 1 and product 1 exist for company alpha, not for this company.
      const reply = await create({ customerId: 1, items: [{ productId: 1, quantity: 1 }] });
      expect(reply.result?.isError).toBe(true);
      const text = reply.result!.content[0]!.text;
      expect(text).not.toContain("Amina");
      expect(text).not.toContain("A4 Copy Paper");
    });

    it("refuses to use another company's customer, even for a company that has data", async () => {
      // The caller is alpha; customer 50 belongs to org-create-order.
      const before = await orderCount();
      const reply = await create({ customerId: 50, items: [{ productId: 60, quantity: 1 }] }, orgs.alpha);
      expect(reply.result?.isError).toBe(true);
      expect(reply.result!.content[0]!.text).toContain("No customer with id 50");
      expect(reply.result!.content[0]!.text).not.toContain("Create Test Customer");
      expect(await orderCount()).toBe(before);
    });

    it("leaves no order behind when saving the lines fails: the whole transaction is rolled back", async () => {
      const before = await orderCount();
      await expect(
        forTenant({ orgId: ORG }, async (db) => {
          await db.query(INSERT_ORDER_SQL, [ORG, "ORD-ROLLBACK0001", 50]);
          // Product 99999 does not exist, so this violates the foreign key.
          await db.query(
            "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 'ORD-ROLLBACK0001', 1, 99999, 1, 1)",
            [ORG],
          );
        }),
      ).rejects.toThrow();
      expect(await orderCount()).toBe(before);
      expect(await sql("SELECT 1 FROM public.orders WHERE org_id = $1 AND order_id = 'ORD-ROLLBACK0001'", [ORG])).toEqual([]);
    });
  });
});
