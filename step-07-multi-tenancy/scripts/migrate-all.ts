// Migrations for every tenant database (run with `npm run db:migrate:all`).
//
// The shared database and each enterprise company's own database must have exactly the same
// schema, so tools work the same on every tier. This script applies the same numbered files in
// db/migrations/ to each of them, with the same runner as `npm run db:migrate`
// (runMigrations in migrate.ts), one database after another.
//
// Which databases:
//   DATABASE_URL          the shared database (owner role), the same as db:migrate
//   TENANT_DATABASE_URLS  the enterprise databases, comma-separated (owner role). Optional.
// Both come from the shell or from .dev.vars (git-ignored), never from the repository.
//
// A failure on one database does not hide the others: every database is tried, the report
// says which failed, and the script exits with code 1 if any did. Run it again after fixing:
// databases that are already up to date report "Nothing to run".
//
// It runs on your machine, never in the Worker. It prints no connection string or password:
// each database is named by its host and database name only.
import { describeError, runMigrations } from "./migrate";

interface Target {
  label: string;
  url: string;
}

function loadEnv(): void {
  // Node does not read .dev.vars by itself. A variable already set in the shell wins.
  if (!process.env.DATABASE_URL) {
    try {
      process.loadEnvFile(".dev.vars");
    } catch {
      // No .dev.vars: the checks below explain what to do.
    }
  }
}

// How a database is named in the report: host and database name, never the user or password.
function labelFor(url: URL): string {
  return `${url.host}/${url.pathname.replace(/^\//, "")}`;
}

// The databases to migrate, shared first, each once. Returns an error message instead if a
// value is missing or is not a Postgres connection string.
function parseTargets(shared: string | undefined, tenants: string | undefined): Target[] | string {
  if (!shared) return "DATABASE_URL is not set. Add it to .dev.vars (see .dev.vars.example).";
  const entries = [shared, ...(tenants ?? "").split(",").map((s) => s.trim()).filter(Boolean)];
  const targets: Target[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const name = index === 0 ? "DATABASE_URL" : `TENANT_DATABASE_URLS entry ${index}`;
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      return `${name} is not a connection string. Nothing was migrated.`;
    }
    if (!/^postgres(ql)?:$/.test(url.protocol) || url.pathname.length <= 1) {
      return `${name} must be a postgresql:// connection string that names a database. Nothing was migrated.`;
    }
    // The same database listed twice is migrated once.
    const key = `${url.host}/${url.pathname}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ label: labelFor(url), url: entry });
  }
  return targets;
}

async function main(): Promise<void> {
  loadEnv();
  const targets = parseTargets(process.env.DATABASE_URL, process.env.TENANT_DATABASE_URLS);
  if (typeof targets === "string") {
    console.error(targets);
    process.exitCode = 1;
    return;
  }

  console.log(`Migrating ${targets.length} tenant database(s).`);
  const failed: string[] = [];
  for (const target of targets) {
    console.log(`\n== ${target.label}`);
    const log = { info: (line: string) => console.log(`   ${line}`), error: (line: string) => console.error(`   ${line}`) };
    try {
      if (!(await runMigrations(target.url, log))) failed.push(target.label);
    } catch (err) {
      // For example a database that does not exist, or a wrong password.
      log.error(`Could not migrate: ${describeError(err)}`);
      failed.push(target.label);
    }
  }

  if (failed.length > 0) {
    console.error(`\nFailed on ${failed.length} of ${targets.length} database(s): ${failed.join(", ")}`);
    process.exitCode = 1;
    return;
  }
  console.log(`\nAll ${targets.length} tenant database(s) are up to date.`);
}

main().catch((err) => {
  console.error("Migrate-all failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
