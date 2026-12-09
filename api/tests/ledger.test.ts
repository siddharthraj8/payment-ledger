import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { seedSystemAccounts } from "../src/db/seed.js";
import { AppError } from "../src/lib/errors.js";
import { postEntries } from "../src/services/ledgerService.js";
import { createTestDb, truncateAllData } from "./helpers/db.js";

interface WalletTxResponse {
  transaction: {
    id: string;
    type: string;
    description: string | null;
    reversesId: string | null;
    createdBy: string | null;
    createdAt: string;
  };
  entries: {
    id: string;
    transactionId: string;
    accountId: string;
    amountMinor: string;
    createdAt: string;
  }[];
  balanceMinor: string;
}

interface ErrorResponse {
  error: {
    code: string;
    message: string;
    requestId: string;
  };
}

async function createUserAndWallet(
  app: ReturnType<typeof createApp>,
  email: string,
  currency: "INR" | "USD" | "EUR" = "INR"
) {
  const authRes = await request(app).post("/auth/register").send({
    email,
    password: "Password123!"
  });
  expect(authRes.status).toBe(201);
  const { user, token } = authRes.body as { user: { id: string }; token: string };

  const accRes = await request(app)
    .post("/accounts")
    .set("Authorization", `Bearer ${token}`)
    .send({ name: `${currency} Wallet`, currency });
  expect(accRes.status).toBe(201);
  const { account } = accRes.body as { account: { id: string } };

  return { userId: user.id, token, accountId: account.id };
}

describe("ledger core, deposits, and withdrawals", () => {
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

  it("deposits into a wallet, debits the system account, and sums entries to zero", async () => {
    const alice = await createUserAndWallet(app, "alice@example.com", "INR");

    const res = await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 50000, description: "Initial top-up" });

    expect(res.status).toBe(201);
    const body = res.body as WalletTxResponse;
    expect(body.transaction.type).toBe("deposit");
    expect(body.transaction.description).toBe("Initial top-up");
    expect(body.balanceMinor).toBe("50000");
    expect(body.entries).toHaveLength(2);

    const [entrySum] = await db<{ total: string }[]>`
      SELECT SUM(amount_minor)::text AS total
      FROM entries
      WHERE transaction_id = ${body.transaction.id}
    `;
    expect(entrySum?.total).toBe("0");

    const [systemAcc] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE kind = 'system' AND currency = 'INR'
    `;
    expect(systemAcc?.balance_minor).toBe("-50000");

    const getRes = await request(app)
      .get(`/accounts/${alice.accountId}`)
      .set("Authorization", `Bearer ${alice.token}`);
    expect(getRes.status).toBe(200);
    expect((getRes.body as { account: { balanceMinor: string } }).account.balanceMinor).toBe("50000");
  });

  it("withdraws from a wallet, credits the system account, and keeps every transaction balanced", async () => {
    const alice = await createUserAndWallet(app, "alice2@example.com", "USD");

    const depositRes = await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: "9007199254740995" });
    expect(depositRes.status).toBe(201);

    const withdrawRes = await request(app)
      .post("/withdrawals")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: "9007199254740993", description: "Cash out" });

    expect(withdrawRes.status).toBe(201);
    const body = withdrawRes.body as WalletTxResponse;
    expect(body.transaction.type).toBe("withdrawal");
    expect(body.balanceMinor).toBe("2");

    const [systemAcc] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE kind = 'system' AND currency = 'USD'
    `;
    expect(systemAcc?.balance_minor).toBe("-2");

    const unbalancedTxs = await db<{ transaction_id: string }[]>`
      SELECT transaction_id
      FROM entries
      GROUP BY transaction_id
      HAVING SUM(amount_minor) <> 0
    `;
    expect(unbalancedTxs).toHaveLength(0);

    const mismatchedAccounts = await db<{ id: string }[]>`
      SELECT a.id
      FROM accounts a
      LEFT JOIN entries e ON e.account_id = a.id
      GROUP BY a.id, a.balance_minor
      HAVING a.balance_minor <> COALESCE(SUM(e.amount_minor), 0)
    `;
    expect(mismatchedAccounts).toHaveLength(0);
  });

  it("rejects withdrawal overdraft with 422 and rolls back cleanly", async () => {
    const alice = await createUserAndWallet(app, "overdraft@example.com", "EUR");

    const emptyWithdraw = await request(app)
      .post("/withdrawals")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 1 });
    expect(emptyWithdraw.status).toBe(422);
    expect((emptyWithdraw.body as ErrorResponse).error.code).toBe("INSUFFICIENT_FUNDS");

    await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 500 });

    const overWithdraw = await request(app)
      .post("/withdrawals")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 501 });
    expect(overWithdraw.status).toBe(422);
    expect((overWithdraw.body as ErrorResponse).error.code).toBe("INSUFFICIENT_FUNDS");

    const [wallet] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE id = ${alice.accountId}
    `;
    expect(wallet?.balance_minor).toBe("500");

    const [txCount] = await db<{ count: string }[]>`
      SELECT COUNT(*)::text AS count FROM transactions
    `;
    expect(txCount?.count).toBe("1");
  });

  it("rejects non-zero-sum, zero-amount, and single-entry postings inside postEntries without leaving DB side effects", async () => {
    const alice = await createUserAndWallet(app, "postentries@example.com", "INR");
    const [systemAcc] = await db<{ id: string }[]>`
      SELECT id FROM accounts WHERE kind = 'system' AND currency = 'INR'
    `;
    if (!systemAcc) {
      throw new Error("Expected seeded INR system account");
    }

    await expect(
      db.begin(async (tx) => {
        await postEntries(
          tx,
          [
            { accountId: systemAcc.id, amountMinor: -100n },
            { accountId: alice.accountId, amountMinor: 101n }
          ],
          { type: "deposit", createdBy: alice.userId }
        );
      })
    ).rejects.toThrow(AppError);

    await expect(
      db.begin(async (tx) => {
        await postEntries(
          tx,
          [
            { accountId: systemAcc.id, amountMinor: 0n },
            { accountId: alice.accountId, amountMinor: 0n }
          ],
          { type: "deposit", createdBy: alice.userId }
        );
      })
    ).rejects.toThrow(AppError);

    await expect(
      db.begin(async (tx) => {
        await postEntries(
          tx,
          [{ accountId: alice.accountId, amountMinor: 100n }],
          { type: "deposit", createdBy: alice.userId }
        );
      })
    ).rejects.toThrow(AppError);

    const [txCount] = await db<{ count: string }[]>`
      SELECT COUNT(*)::text AS count FROM transactions
    `;
    const [entryCount] = await db<{ count: string }[]>`
      SELECT COUNT(*)::text AS count FROM entries
    `;
    expect(txCount?.count).toBe("0");
    expect(entryCount?.count).toBe("0");
  });

  it("rejects non-positive, non-integer, and invalid amounts with 400", async () => {
    const alice = await createUserAndWallet(app, "amounts@example.com", "INR");
    const invalidAmounts = [
      0,
      -100,
      10.5,
      "0",
      "0100",
      "-50",
      "10.5",
      "abc",
      "9223372036854775808",
      null,
      true
    ];

    for (const amountMinor of invalidAmounts) {
      const depRes = await request(app)
        .post("/deposits")
        .set("Authorization", `Bearer ${alice.token}`)
        .set("Idempotency-Key", randomUUID())
        .send({ accountId: alice.accountId, amountMinor });
      expect(depRes.status).toBe(400);
      expect((depRes.body as ErrorResponse).error.code).toBe("VALIDATION_ERROR");

      const wdrRes = await request(app)
        .post("/withdrawals")
        .set("Authorization", `Bearer ${alice.token}`)
        .set("Idempotency-Key", randomUUID())
        .send({ accountId: alice.accountId, amountMinor });
      expect(wdrRes.status).toBe(400);
      expect((wdrRes.body as ErrorResponse).error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("prevents depositing into or withdrawing from another user's wallet and requires auth", async () => {
    const userA = await createUserAndWallet(app, "usera@example.com", "INR");
    const userB = await createUserAndWallet(app, "userb@example.com", "INR");

    await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${userB.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: userB.accountId, amountMinor: 1000 });

    const crossDeposit = await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${userA.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: userB.accountId, amountMinor: 500 });
    expect(crossDeposit.status).toBe(404);

    const crossWithdraw = await request(app)
      .post("/withdrawals")
      .set("Authorization", `Bearer ${userA.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: userB.accountId, amountMinor: 500 });
    expect(crossWithdraw.status).toBe(404);

    const unauthDeposit = await request(app)
      .post("/deposits")
      .send({ accountId: userB.accountId, amountMinor: 500 });
    const unauthWithdraw = await request(app)
      .post("/withdrawals")
      .send({ accountId: userB.accountId, amountMinor: 500 });
    expect(unauthDeposit.status).toBe(401);
    expect(unauthWithdraw.status).toBe(401);
  });
});
