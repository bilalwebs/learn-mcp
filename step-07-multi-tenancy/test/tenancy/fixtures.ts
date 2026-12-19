import { env } from "cloudflare:workers";
import type { Identity, Role } from "../../src/identity";
import { adminSql, pointAtTestDatabaseAsRestrictedRole, testDb } from "../db/support";

// The cross-tenant suite's companies (README build step 7): one on the shared tier and one on
// the enterprise tier, each with data nobody else has, plus users in D1 to act as.
//
// Each test file passes its own tag, so its companies never meet another file's, because the
// files run at the same time against the same throwaway Neon databases.
//
// Decoys: the shared company's ID also has a row INSIDE the enterprise database, and the
// enterprise company's ID has a row INSIDE the shared database. Neither should ever be read.
// If routing ever sent a company to the wrong database, its replies would contain "DECOY".

export const DECOY = "DECOY";

export interface TenancyCompanies {
  tag: string;
  shared: { orgId: string; customer: string; orderId: string; customerId: number; productId: number };
  enterprise: { orgId: string; customer: string; orderId: string; customerId: number; productId: number };
  users: {
    // Admin of the shared company only.
    sharedAdmin: Identity & { email: string };
    // A member (not admin) of the shared company only.
    sharedMember: Identity & { email: string };
    // Admin of the enterprise company only.
    enterpriseAdmin: Identity & { email: string };
    // Member of both companies: acting in the shared company.
    both: Identity & { email: string };
  };
}

export function tenancyCompanies(tag: string): TenancyCompanies {
  const shared = `org-tn-${tag}-shared`;
  const enterprise = `org-tn-${tag}-ent`;
  const user = (name: string, orgId: string, role: Role) => ({ userId: `user-tn-${tag}-${name}`, orgId, role, email: `${name}-${tag}@tenancy.test` });
  return {
    tag,
    // Different customer and product IDs per company, so a guessed ID is a real other company's ID.
    shared: { orgId: shared, customer: `Shared Tenancy Customer ${tag}`, orderId: `SH-${tag}-1`, customerId: 11, productId: 21 },
    enterprise: { orgId: enterprise, customer: `Enterprise Tenancy Customer ${tag}`, orderId: `EN-${tag}-1`, customerId: 17, productId: 27 },
    users: {
      sharedAdmin: user("shared-admin", shared, "admin"),
      sharedMember: user("shared-member", shared, "member"),
      enterpriseAdmin: user("ent-admin", enterprise, "admin"),
      both: user("both", shared, "member"),
    },
  };
}

// One company's rows: a category, a product, a customer, an order with one line.
function companyRows(orgId: string, customerId: number, productId: number, customer: string, orderId: string): [string, unknown[]][] {
  return [
    ["INSERT INTO public.categories (org_id, category_id, category_name) VALUES ($1, $2, $3)", [orgId, productId, `Category of ${customer}`]],
    [
      "INSERT INTO public.products (org_id, product_id, product_name, category_id, catalog_price) VALUES ($1, $2, $3, $2, 10)",
      [orgId, productId, `Product of ${customer}`],
    ],
    [
      "INSERT INTO public.customers (org_id, customer_id, customer_name, customer_email, customer_city) VALUES ($1, $2, $3, $4, 'Lahore')",
      [orgId, customerId, customer, `${orgId}-${customerId}@customers.test`],
    ],
    ["INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, now())", [orgId, orderId, customerId]],
    [
      "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, $3, 3, 10)",
      [orgId, orderId, productId],
    ],
  ];
}

const BUSINESS_TABLES_IN_DELETE_ORDER = [
  "public.order_items",
  "public.orders",
  "public.customers",
  "public.products",
  "public.categories",
  "public.company_settings",
];

async function deleteCompanyRows(orgIds: string[]): Promise<void> {
  for (const database of ["shared", "enterprise"] as const) {
    for (const table of BUSINESS_TABLES_IN_DELETE_ORDER) {
      await adminSql(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [orgIds], database);
    }
  }
  await adminSql("DELETE FROM public.tenants WHERE org_id = ANY($1)", [orgIds]);
}

// Seed both companies in Neon, as the owner (BYPASSRLS), then point the Worker at the test
// databases as the restricted role, so row-level security really applies to everything after.
export async function seedNeon(c: TenancyCompanies): Promise<void> {
  if (!testDb) return;
  await deleteCompanyRows([c.shared.orgId, c.enterprise.orgId]);

  // The enterprise company's tier. Written by the owner, never by the Worker.
  await adminSql("INSERT INTO public.tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE')", [c.enterprise.orgId]);

  const s = c.shared;
  const e = c.enterprise;
  for (const [sql, params] of companyRows(s.orgId, s.customerId, s.productId, s.customer, s.orderId)) await adminSql(sql, params, "shared");
  for (const [sql, params] of companyRows(e.orgId, e.customerId, e.productId, e.customer, e.orderId)) await adminSql(sql, params, "enterprise");

  // The decoys: each company's ID in the database it must never reach.
  for (const [sql, params] of companyRows(s.orgId, s.customerId, s.productId, `${DECOY} shared company row in the enterprise database ${c.tag}`, `${DECOY}-SH-${c.tag}`)) {
    await adminSql(sql, params, "enterprise");
  }
  for (const [sql, params] of companyRows(e.orgId, e.customerId, e.productId, `${DECOY} enterprise company row in the shared database ${c.tag}`, `${DECOY}-EN-${c.tag}`)) {
    await adminSql(sql, params, "shared");
  }

  pointAtTestDatabaseAsRestrictedRole();
}

export async function cleanNeon(c: TenancyCompanies): Promise<void> {
  if (!testDb) return;
  await deleteCompanyRows([c.shared.orgId, c.enterprise.orgId]);
}

// The companies, their users and memberships in D1 (Better Auth's tables), for the tools that
// read members and companies there.
export async function seedD1(c: TenancyCompanies): Promise<void> {
  const now = new Date().toISOString();
  const u = c.users;
  const statements = [
    env.DB.prepare("insert or ignore into organization (id, name, slug, createdAt) values (?, ?, ?, ?)").bind(c.shared.orgId, `Shared Co ${c.tag}`, c.shared.orgId, now),
    env.DB.prepare("insert or ignore into organization (id, name, slug, createdAt) values (?, ?, ?, ?)").bind(c.enterprise.orgId, `Enterprise Co ${c.tag}`, c.enterprise.orgId, now),
  ];
  for (const person of [u.sharedAdmin, u.sharedMember, u.enterpriseAdmin, u.both]) {
    statements.push(
      env.DB.prepare(`insert or ignore into "user" (id, name, email, emailVerified, createdAt, updatedAt) values (?, ?, ?, 0, ?, ?)`).bind(
        person.userId,
        person.userId,
        person.email,
        now,
        now,
      ),
    );
  }
  const memberships: [string, string, Role][] = [
    [u.sharedAdmin.userId, c.shared.orgId, "admin"],
    [u.sharedMember.userId, c.shared.orgId, "member"],
    [u.enterpriseAdmin.userId, c.enterprise.orgId, "admin"],
    [u.both.userId, c.shared.orgId, "member"],
    [u.both.userId, c.enterprise.orgId, "member"],
  ];
  for (const [userId, orgId, role] of memberships) {
    statements.push(
      env.DB.prepare("insert or ignore into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)").bind(`m-${userId}-${orgId}`, orgId, userId, role, now),
    );
  }
  await env.DB.batch(statements);
}

// Run fn over items, at most `limit` at a time, keeping the results in order. Every tool call
// opens its own Neon connection (an enterprise call opens two), and the other test files share
// the same small Neon compute, so these suites never open more than a few at once: dozens
// together slowed the whole run until other files' tests timed out.
export const NEON_CONCURRENCY = 4;
export async function limited<T, R>(items: readonly T[], fn: (item: T) => Promise<R>, limit = NEON_CONCURRENCY): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Everything a reply says, as one string, to search for another company's data.
export const everything = (value: unknown) => JSON.stringify(value);
