import { sql } from "./client.js";

async function runSeed() {
  await sql`SELECT 1`;
  console.log("Seed runner ready");
  await sql.end();
}

runSeed().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
