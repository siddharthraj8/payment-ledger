import type { Sql } from "postgres";
import { env } from "../../src/config/env.js";
import { createDbClient } from "../../src/db/client.js";

export function getTestDatabaseUrl(): string {
  if (!env.TEST_DATABASE_URL) {
    throw new Error("TEST_DATABASE_URL must be configured to run database tests");
  }
  if (env.TEST_DATABASE_URL === env.DATABASE_URL) {
    throw new Error("TEST_DATABASE_URL must be different from DATABASE_URL");
  }
  return env.TEST_DATABASE_URL;
}

export function createTestDb(): Sql {
  return createDbClient(getTestDatabaseUrl(), {
    onnotice: () => {}
  });
}

export async function dropAllTables(db: Sql): Promise<void> {
  await db`
    DROP TABLE IF EXISTS
      idempotency_keys,
      entries,
      transactions,
      accounts,
      users,
      schema_migrations
    CASCADE
  `;
}

export async function truncateAllData(db: Sql): Promise<void> {
  await db`
    TRUNCATE TABLE
      idempotency_keys,
      entries,
      transactions,
      accounts,
      users
    RESTART IDENTITY CASCADE
  `;
}
