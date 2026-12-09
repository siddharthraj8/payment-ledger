import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { promoteUserToAdmin } from "../src/db/promoteAdmin.js";
import { seedSystemAccounts } from "../src/db/seed.js";
import type { ReconcileReport } from "../src/services/reconcileService.js";
import { createTestDb, truncateAllData } from "./helpers/db.js";

interface ErrorResponse {
  error: {
    code: string;
    message: string;
    requestId: string;
  };
}

async function createUserWallet(
  app: ReturnType<typeof createApp>,
  email: string,
  currency: "INR" | "USD" | "EUR" = "INR"
) {
  const authRes = await request(app).post("/auth/register").send({
    email,
    password: "Password123!"
  });
  expect(authRes.status).toBe(201);
  const { user, token } = authRes.body as { user: { id: string; email: string }; token: string };

  const accRes = await request(app)
    .post("/accounts")
    .set("Authorization", `Bearer ${token}`)
    .send({ name: `${currency} Wallet`, currency });
  expect(accRes.status).toBe(201);
  const { account } = accRes.body as { account: { id: string } };

  return { userId: user.id, email: user.email, token, accountId: account.id };
}

async function createAdminToken(
  app: ReturnType<typeof createApp>,
  db: ReturnType<typeof createTestDb>,
  email: string
): Promise<string> {
  await request(app).post("/auth/register").send({
    email,
    password: "Password123!"
  });
  await promoteUserToAdmin(db, email);
  const loginRes = await request(app).post("/auth/login").send({
    email,
    password: "Password123!"
  });
  expect(loginRes.status).toBe(200);
  return (loginRes.body as { token: string }).token;
}

describe("reconciliation and integrity", () => {
  const db = createTestDb();
  const app = createApp({ db });

  beforeAll(async () => {
    await runMigrations(db);
  });

  beforeEach(async () => {
    await truncateAllData(db);
    await seedSystemAccounts(db);
  });

  afterAll(async () => {
    await db.end();
  });

  it("reports clean on healthy multi-currency ledger activity", async () => {
    const adminToken = await createAdminToken(app, db, "admin@example.com");
    const alice = await createUserWallet(app, "alice@example.com", "INR");
    const bob = await createUserWallet(app, "bob@example.com", "INR");
    const aliceUsd = await request(app)
      .post("/accounts")
      .set("Authorization", `Bearer ${alice.token}`)
      .send({ name: "USD Wallet", currency: "USD" });
    const usdAccountId = (aliceUsd.body as { account: { id: string } }).account.id;

    await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 10000 });

    const transferRes = await request(app)
      .post("/transfers")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ fromAccountId: alice.accountId, toAccountId: bob.accountId, amountMinor: 4000 });
    const transferTxId = (transferRes.body as { transaction: { id: string } }).transaction.id;

    await request(app)
      .post(`/transactions/${transferTxId}/reverse`)
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send();

    await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: usdAccountId, amountMinor: 2500 });

    await request(app)
      .post("/withdrawals")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: usdAccountId, amountMinor: 500 });

    const reconcileRes = await request(app)
      .get("/admin/reconcile")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(reconcileRes.status).toBe(200);
    expect(reconcileRes.body).toEqual({
      ok: true,
      checks: {
        accountBalancesMatchEntries: { ok: true, offendingIds: [] },
        transactionsSumToZero: { ok: true, offendingIds: [] },
        currencyBalancesSumToZero: { ok: true, offendingIds: [] }
      }
    });
  });

  it("detects a deliberately corrupted cached account balance", async () => {
    const adminToken = await createAdminToken(app, db, "admin2@example.com");
    const alice = await createUserWallet(app, "corrupt@example.com", "INR");

    await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 1000 });

    await db`
      UPDATE accounts
      SET balance_minor = balance_minor + 500
      WHERE id = ${alice.accountId}
    `;

    const reconcileRes = await request(app)
      .get("/admin/reconcile")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(reconcileRes.status).toBe(200);
    const body = reconcileRes.body as ReconcileReport;
    expect(body.ok).toBe(false);
    expect(body.checks.accountBalancesMatchEntries).toEqual({
      ok: false,
      offendingIds: [alice.accountId]
    });
    expect(body.checks.currencyBalancesSumToZero).toEqual({
      ok: false,
      offendingIds: ["INR"]
    });
    expect(body.checks.transactionsSumToZero).toEqual({
      ok: true,
      offendingIds: []
    });
  });

  it("detects a deliberately inserted non-zero-sum transaction and orphan transaction", async () => {
    const adminToken = await createAdminToken(app, db, "admin3@example.com");
    const alice = await createUserWallet(app, "unbalanced@example.com", "USD");

    const [systemUsd] = await db<{ id: string }[]>`
      SELECT id FROM accounts WHERE kind = 'system' AND currency = 'USD'
    `;
    if (!systemUsd) {
      throw new Error("Expected USD system account");
    }

    const [badTx] = await db<{ id: string }[]>`
      INSERT INTO transactions (type, description, created_by)
      VALUES ('deposit', 'Corrupted unbalanced tx', ${alice.userId})
      RETURNING id
    `;
    if (!badTx) {
      throw new Error("Expected inserted transaction");
    }

    await db`
      INSERT INTO entries (transaction_id, account_id, amount_minor)
      VALUES
        (${badTx.id}, ${systemUsd.id}, -100),
        (${badTx.id}, ${alice.accountId}, 150)
    `;

    await db`
      UPDATE accounts SET balance_minor = balance_minor - 100 WHERE id = ${systemUsd.id}
    `;
    await db`
      UPDATE accounts SET balance_minor = balance_minor + 150 WHERE id = ${alice.accountId}
    `;

    const [orphanTx] = await db<{ id: string }[]>`
      INSERT INTO transactions (type, description, created_by)
      VALUES ('transfer', 'Orphan empty tx', ${alice.userId})
      RETURNING id
    `;
    if (!orphanTx) {
      throw new Error("Expected orphan transaction");
    }

    const reconcileRes = await request(app)
      .get("/admin/reconcile")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(reconcileRes.status).toBe(200);
    const body = reconcileRes.body as ReconcileReport;
    expect(body.ok).toBe(false);
    expect(body.checks.accountBalancesMatchEntries).toEqual({
      ok: true,
      offendingIds: []
    });
    expect(body.checks.transactionsSumToZero.ok).toBe(false);
    expect(body.checks.transactionsSumToZero.offendingIds).toEqual(
      [badTx.id, orphanTx.id].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    );
    expect(body.checks.currencyBalancesSumToZero).toEqual({
      ok: false,
      offendingIds: ["USD"]
    });
  });

  it("returns 403 for a normal user and 401 without a token", async () => {
    const regularUser = await createUserWallet(app, "normal@example.com", "INR");

    const unauthRes = await request(app).get("/admin/reconcile");
    expect(unauthRes.status).toBe(401);
    expect((unauthRes.body as ErrorResponse).error.code).toBe("UNAUTHORIZED");

    const forbiddenRes = await request(app)
      .get("/admin/reconcile")
      .set("Authorization", `Bearer ${regularUser.token}`);
    expect(forbiddenRes.status).toBe(403);
    expect((forbiddenRes.body as ErrorResponse).error.code).toBe("FORBIDDEN");
  });

  it("promotes a user to admin by email and rejects unknown email", async () => {
    const user = await createUserWallet(app, "promote-me@example.com", "EUR");
    const promoted = await promoteUserToAdmin(db, "  PROMOTE-ME@Example.com ");
    expect(promoted).toEqual({
      id: user.userId,
      email: "promote-me@example.com",
      role: "admin"
    });

    await expect(promoteUserToAdmin(db, "missing@example.com")).rejects.toThrow(
      /User not found for email/
    );
  });
});
