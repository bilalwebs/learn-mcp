import { env } from "cloudflare:workers";
import type pg from "pg";

// The tenant router: the one place that decides which database a company's queries reach.
//
//   shared tier      -> the shared Hyperdrive binding (HYPERDRIVE), kept apart by row-level security
//   enterprise tier  -> the company's own Neon database, through its own Hyperdrive binding
//
// Tools never see this: they call forTenant (tenant.ts), which asks the router. A company's
// tier comes from the tenants table (migration 0008) in the shared database. A company with
// no row there is on the shared tier.

export type Tier = "shared" | "enterprise";

export interface TenantPlacement {
  tier: Tier;
  // The Hyperdrive binding of the company's own database. Only for the enterprise tier.
  databaseBinding: string | null;
}

// The bindings a dedicated database may use. A binding name read from the tenants table is
// used only if it is in this list, so a row can never point the Worker at anything else.
// Adding an enterprise database means adding its binding to cloudflare.config.ts and here.
export const DEDICATED_BINDINGS = ["HYPERDRIVE_ENTERPRISE"] as const;
type DedicatedBinding = (typeof DEDICATED_BINDINGS)[number];

// $1 is the company. It runs inside the transaction forTenant opened with that company set,
// so row-level security also limits it to that company's own row.
export const TENANT_PLACEMENT_SQL = `
  SELECT tier, database_binding
  FROM public.tenants
  WHERE org_id = $1`;

// Read the company's placement on a connection to the shared database whose transaction has
// already set app.tenant_id to that company.
export async function readPlacement(db: pg.Client, orgId: string): Promise<TenantPlacement> {
  const result = await db.query<{ tier: string; database_binding: string | null }>(TENANT_PLACEMENT_SQL, [orgId]);
  const row = result.rows[0];
  if (!row) return { tier: "shared", databaseBinding: null };
  if (row.tier === "shared") return { tier: "shared", databaseBinding: null };
  if (row.tier === "enterprise") return { tier: "enterprise", databaseBinding: row.database_binding };
  // The table's CHECK makes this impossible; refuse rather than guess.
  throw new Error("unknown tenant tier");
}

function isDedicatedBinding(name: string | null): name is DedicatedBinding {
  return name !== null && (DEDICATED_BINDINGS as readonly string[]).includes(name);
}

// The connection string of the shared database (the shared Hyperdrive pool).
export function sharedConnectionString(): string {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (!connectionString) throw new Error("The HYPERDRIVE binding is not configured");
  return connectionString;
}

// The connection string of an enterprise company's own database. Fails closed: if the
// binding is not on the allow-list or not configured, the call fails. It never falls back
// to the shared database, where the company's data does not live.
export function dedicatedConnectionString(placement: TenantPlacement): string {
  if (placement.tier !== "enterprise") throw new Error("only an enterprise company has its own database");
  if (!isDedicatedBinding(placement.databaseBinding)) {
    throw new Error("this company's dedicated database binding is not on the router's allow-list");
  }
  // The dedicated bindings are added to cloudflare.config.ts one by one, so they are not all
  // in the generated Env type yet. Read the binding by its allow-listed name.
  const binding = (env as unknown as Record<string, { connectionString?: string } | undefined>)[placement.databaseBinding];
  const connectionString = binding?.connectionString;
  if (!connectionString) throw new Error(`The ${placement.databaseBinding} binding is not configured`);
  return connectionString;
}
