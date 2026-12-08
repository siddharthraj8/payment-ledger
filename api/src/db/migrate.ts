import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Sql } from "postgres";

function resolveMigrationsDir(customDir?: string): string {
  if (customDir) {
    return customDir;
  }
  const localDir = path.resolve(import.meta.dirname, "migrations");
  if (existsSync(localDir)) {
    return localDir;
  }
  return path.resolve(process.cwd(), "src/db/migrations");
}

export async function runMigrations(db: Sql, customDir?: string): Promise<string[]> {
  const migrationsDir = resolveMigrationsDir(customDir);
  const [existingTable] = await db<{ table_name: string | null }[]>`
    SELECT to_regclass('schema_migrations')::text AS table_name
  `;
  if (!existingTable?.table_name) {
    await db`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `;
  }

  const appliedRows = await db<{ name: string }[]>`
    SELECT name FROM schema_migrations ORDER BY name ASC
  `;
  const appliedSet = new Set(appliedRows.map((row) => row.name));

  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  const newlyApplied: string[] = [];

  for (const filename of files) {
    if (appliedSet.has(filename)) {
      continue;
    }
    const filePath = path.join(migrationsDir, filename);
    const sqlText = readFileSync(filePath, "utf8");
    await db.begin(async (tx) => {
      await tx.unsafe(sqlText, { simple: true });
      await tx`INSERT INTO schema_migrations (name) VALUES (${filename})`;
    });
    newlyApplied.push(filename);
  }

  return newlyApplied;
}

const entryArg = process.argv[1];
const isDirectExecution =
  entryArg !== undefined && pathToFileURL(path.resolve(entryArg)).href === import.meta.url;

if (isDirectExecution) {
  const { sql } = await import("./client.js");
  try {
    const applied = await runMigrations(sql);
    console.log(
      applied.length > 0
        ? `Applied migrations: ${applied.join(", ")}`
        : "No pending migrations"
    );
  } catch (error: unknown) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}
