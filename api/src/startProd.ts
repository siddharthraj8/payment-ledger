import { env } from "./config/env.js";
import { createDbClient } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { seedSystemAccounts } from "./db/seed.js";
import { seedDemoData } from "./db/seedDemo.js";

const setupDb = createDbClient(env.DATABASE_URL);
try {
  const applied = await runMigrations(setupDb);
  console.log(
    JSON.stringify({
      level: "info",
      event: "migrations_checked",
      appliedCount: applied.length
    })
  );
  await seedSystemAccounts(setupDb);
  if (process.env.SEED_DEMO === "true") {
    const demo = await seedDemoData(setupDb);
    console.log(
      JSON.stringify({
        level: "info",
        event: "demo_seeded",
        email: demo.email
      })
    );
  }
} finally {
  await setupDb.end();
}

await import("./server.js");
