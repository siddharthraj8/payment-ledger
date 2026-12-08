import { sql } from "./client.js";

async function runMigrations() {
  await sql`SELECT 1`;
  console.log("Migration runner ready");
  await sql.end();
}

runMigrations().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
