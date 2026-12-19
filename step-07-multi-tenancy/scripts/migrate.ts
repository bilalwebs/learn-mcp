// Migration runner for the Neon business database (run with `npm run db:migrate`).
//
// It applies the numbered SQL files in db/migrations/, in order, once each. Every file
// runs in its own transaction together with the row that records it in
// schema_migrations, so a file is either fully applied and recorded, or not at all.
// A file that was already applied is never run again, and editing one after it was
// applied stops the run: a change to the schema is always a new numbered file.
//
// It runs on your machine, never in the Worker. It prints no connection string.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";

const MIGRATIONS_DIR = path.join("db", "migrations");

// Node does not read .dev.vars by itself. A variable already set in the shell wins,
// so a CI job or a one-off run against another branch can override the file.
function loadDatabaseUrl(): string {
  if (!process.env.DATABASE_URL) {
    try {
      process.loadEnvFile(".dev.vars");
    } catch {
      // No .dev.vars: the check below explains what to do.
    }
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set. Add it to .dev.vars (see .dev.vars.example).");
    process.exit(1);
  }
  return url;
}

// The table that remembers which migration files have run. The checksum lets a later
// version of this runner notice that an already-applied file was edited, which must
// never happen: a change to the schema is always a new numbered file.
export async function ensureMigrationsTable(db: pg.Client): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   TEXT PRIMARY KEY,
      checksum   TEXT NOT NULL,
      applied_at TIMESTAMP DEFAULT NOW()
    )
  `);
}

type MigrationFile = { filename: string; sql: string; checksum: string };

// The .sql files in db/migrations/, in alphabetical order. The names start with a
// number (0001_..., 0002_...), so alphabetical order is the order they must run in.
// A missing folder means "no migrations yet", not an error.
async function listMigrationFiles(): Promise<MigrationFile[]> {
  let names: string[];
  try {
    names = await readdir(MIGRATIONS_DIR);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const filenames = names.filter((n) => n.endsWith(".sql")).sort();
  return Promise.all(
    filenames.map(async (filename) => {
      const sql = await readFile(path.join(MIGRATIONS_DIR, filename), "utf8");
      return { filename, sql, checksum: createHash("sha256").update(sql).digest("hex") };
    }),
  );
}

async function listAppliedMigrations(db: pg.Client): Promise<Map<string, string>> {
  const result = await db.query<{ filename: string; checksum: string }>(
    "SELECT filename, checksum FROM schema_migrations",
  );
  return new Map(result.rows.map((row) => [row.filename, row.checksum]));
}

// Run one file and record it, as one unit. If the SQL or the insert fails, the
// rollback undoes both, so schema_migrations never claims a file that did not finish.
async function applyMigration(db: pg.Client, file: MigrationFile): Promise<void> {
  await db.query("BEGIN");
  try {
    await db.query(file.sql);
    await db.query(
      "INSERT INTO schema_migrations (filename, checksum, applied_at) VALUES ($1, $2, NOW())",
      [file.filename, file.checksum],
    );
    await db.query("COMMIT");
  } catch (err) {
    // A failed rollback must not hide the error that caused it.
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

// What we print about a failed migration. The message comes from Postgres and names
// the problem (for example 'relation "x" already exists'). It never contains the
// connection string, and the SQL text is not printed.
function describeError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: string }).code;
    return code ? `${err.message} (SQLSTATE ${code})` : err.message;
  }
  return "unknown error";
}

// Where runMigrations writes its report. The defaults print to the terminal; migrate-all.ts
// passes its own, to label each database's lines.
export interface MigrationLog {
  info: (line: string) => void;
  error: (line: string) => void;
}
const consoleLog: MigrationLog = { info: (line) => console.log(line), error: (line) => console.error(line) };

// Apply every pending migration to one database. Returns true if the database is now fully
// migrated, false if a file was edited after being applied or a migration failed. A connection
// that cannot be opened throws. scripts/migrate-all.ts runs this once per tenant database, so
// every database gets exactly the same steps.
export async function runMigrations(connectionString: string, log: MigrationLog = consoleLog): Promise<boolean> {
  const client = new pg.Client({ connectionString });
  // Without a listener, a dropped connection is an unhandled 'error' event.
  client.on("error", (err) => log.error(`Connection error: ${err.message}`));

  await client.connect();
  try {
    await ensureMigrationsTable(client);

    const files = await listMigrationFiles();
    const applied = await listAppliedMigrations(client);

    // Check every applied file before running anything, so an edited file stops the
    // whole run instead of letting later files run on a schema nobody can explain.
    const edited = files.filter((f) => applied.has(f.filename) && applied.get(f.filename) !== f.checksum);
    if (edited.length > 0) {
      log.error(
        `Stopped: edited after being applied (never edit an applied file; add a new numbered one): ${edited.map((f) => f.filename).join(", ")}`,
      );
      return false;
    }

    log.info(`Found ${files.length} migration file(s) in ${MIGRATIONS_DIR}; ${applied.size} already applied.`);

    const pending = files.filter((f) => !applied.has(f.filename));
    if (pending.length === 0) {
      log.info("Nothing to run.");
      return true;
    }

    for (const file of pending) {
      try {
        await applyMigration(client, file);
        log.info(`Applied ${file.filename}`);
      } catch (err) {
        log.error(`Failed ${file.filename}: ${describeError(err)}`);
        log.error("Rolled back. Later migrations were not run.");
        return false;
      }
    }
    log.info(`Done: ${pending.length} migration(s) applied.`);
    return true;
  } finally {
    await client.end().catch(() => {});
  }
}

export { describeError };

async function main(): Promise<void> {
  if (!(await runMigrations(loadDatabaseUrl()))) process.exitCode = 1;
}

// Run only when this file is the script being run (`npm run db:migrate`), not when
// migrate-all.ts imports runMigrations from it.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("Migration runner failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
