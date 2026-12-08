import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SUPPORTED_CURRENCIES } from "../src/config/currencies.js";
import { runMigrations } from "../src/db/migrate.js";
import { seedSystemAccounts } from "../src/db/seed.js";
import { createTestDb, dropAllTables, truncateAllData } from "./helpers/db.js";

async function expectPgErrorCode(operation: Promise<unknown>, expectedCode: string): Promise<void> {
  try {
    await operation;
    expect.fail(`Expected PostgreSQL error ${expectedCode}, but query succeeded`);
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(postgres.PostgresError);
    if (error instanceof postgres.PostgresError) {
      expect(error.code).toBe(expectedCode);
    }
  }
}

describe("schema, migrations, and seed", () => {
  const db = createTestDb();

  beforeAll(async () => {
    await dropAllTables(db);
    await runMigrations(db);
  });

  beforeEach(async () => {
    await truncateAllData(db);
  });

  afterAll(async () => {
    await db.end();
  });

  it("tracks applied migrations and skips already-applied files on re-run", async () => {
    await dropAllTables(db);
    const firstRun = await runMigrations(db);
    expect(firstRun).toEqual([
      "001_users.sql",
      "002_accounts.sql",
      "003_transactions_entries.sql",
      "004_idempotency_keys.sql",
      "005_indexes.sql"
    ]);

    const secondRun = await runMigrations(db);
    expect(secondRun).toEqual([]);

    const rows = await db<{ name: string }[]>`
      SELECT name FROM schema_migrations ORDER BY name ASC
    `;
    expect(rows.map((row) => row.name)).toEqual(firstRun);
  });

  it("seeds one system account per supported currency and is safe to repeat", async () => {
    await seedSystemAccounts(db);
    await seedSystemAccounts(db);

    const systemAccounts = await db<{ name: string; kind: string; currency: string; user_id: string | null }[]>`
      SELECT name, kind, currency, user_id
      FROM accounts
      WHERE kind = 'system'
      ORDER BY currency ASC
    `;

    expect(systemAccounts).toHaveLength(SUPPORTED_CURRENCIES.length);
    expect(systemAccounts).toEqual([
      { name: "external-EUR", kind: "system", currency: "EUR", user_id: null },
      { name: "external-INR", kind: "system", currency: "INR", user_id: null },
      { name: "external-USD", kind: "system", currency: "USD", user_id: null }
    ]);
  });

  it("rejects a negative wallet balance while allowing negative system account balance", async () => {
    const [user] = await db<{ id: string }[]>`
      INSERT INTO users (email, password_hash)
      VALUES ('wallet@example.com', 'hash')
      RETURNING id
    `;
    if (!user) {
      throw new Error("Expected user row");
    }

    await expectPgErrorCode(
      db`
        INSERT INTO accounts (user_id, name, kind, currency, balance_minor)
        VALUES (${user.id}, 'Main', 'wallet', 'INR', -1)
      `,
      "23514"
    );

    const [systemAccount] = await db<{ balance_minor: string }[]>`
      INSERT INTO accounts (name, kind, currency, balance_minor)
      VALUES ('external-INR', 'system', 'INR', -500)
      RETURNING balance_minor
    `;
    expect(systemAccount?.balance_minor).toBe("-500");
  });

  it("rejects a wallet account without user_id", async () => {
    await expectPgErrorCode(
      db`
        INSERT INTO accounts (name, kind, currency, balance_minor)
        VALUES ('Orphan Wallet', 'wallet', 'USD', 0)
      `,
      "23514"
    );
  });

  it("rejects a zero-amount entry", async () => {
    const [user] = await db<{ id: string }[]>`
      INSERT INTO users (email, password_hash)
      VALUES ('entry@example.com', 'hash')
      RETURNING id
    `;
    if (!user) {
      throw new Error("Expected user row");
    }

    const [wallet] = await db<{ id: string }[]>`
      INSERT INTO accounts (user_id, name, kind, currency)
      VALUES (${user.id}, 'Main', 'wallet', 'USD')
      RETURNING id
    `;
    if (!wallet) {
      throw new Error("Expected wallet row");
    }

    const [txRow] = await db<{ id: string }[]>`
      INSERT INTO transactions (type, created_by)
      VALUES ('deposit', ${user.id})
      RETURNING id
    `;
    if (!txRow) {
      throw new Error("Expected transaction row");
    }

    await expectPgErrorCode(
      db`
        INSERT INTO entries (transaction_id, account_id, amount_minor)
        VALUES (${txRow.id}, ${wallet.id}, 0)
      `,
      "23514"
    );
  });

  it("rejects a second reversal row for the same transaction", async () => {
    const [user] = await db<{ id: string }[]>`
      INSERT INTO users (email, password_hash)
      VALUES ('reverse@example.com', 'hash')
      RETURNING id
    `;
    if (!user) {
      throw new Error("Expected user row");
    }

    const [original] = await db<{ id: string }[]>`
      INSERT INTO transactions (type, created_by)
      VALUES ('transfer', ${user.id})
      RETURNING id
    `;
    if (!original) {
      throw new Error("Expected original transaction row");
    }

    await db`
      INSERT INTO transactions (type, reverses_id, created_by)
      VALUES ('reversal', ${original.id}, ${user.id})
    `;

    await expectPgErrorCode(
      db`
        INSERT INTO transactions (type, reverses_id, created_by)
        VALUES ('reversal', ${original.id}, ${user.id})
      `,
      "23505"
    );
  });
});
