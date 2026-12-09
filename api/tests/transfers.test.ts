import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { seedSystemAccounts } from "../src/db/seed.js";
import { createTestDb, truncateAllData } from "./helpers/db.js";

interface TransferResponse {
  transaction: {
    id: string;
    type: string;
    description: string | null;
  };
  entries: {
    accountId: string;
    amountMinor: string;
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

async function createFundedUser(
  app: ReturnType<typeof createApp>,
  email: string,
  currency: "INR" | "USD" | "EUR",
  initialDepositMinor: string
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

  if (BigInt(initialDepositMinor) > 0n) {
    const depRes = await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: account.id, amountMinor: initialDepositMinor });
    expect(depRes.status).toBe(201);
  }

  return { userId: user.id, token, accountId: account.id };
}

describe("transfers with row locking", () => {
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

  it("transfers between two users' wallets, updates balances, and hides recipient balance", async () => {
    const alice = await createFundedUser(app, "alice@example.com", "INR", "50000");
    const bob = await createFundedUser(app, "bob@example.com", "INR", "10000");

    const res = await request(app)
      .post("/transfers")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({
        fromAccountId: alice.accountId,
        toAccountId: bob.accountId,
        amountMinor: 15000,
        description: "Dinner split"
      });

    expect(res.status).toBe(201);
    const body = res.body as TransferResponse;
    expect(body.transaction.type).toBe("transfer");
    expect(body.transaction.description).toBe("Dinner split");
    expect(body.balanceMinor).toBe("35000");
    expect(body.entries).toHaveLength(2);
    expect(JSON.stringify(body)).not.toContain("25000");

    const [entrySum] = await db<{ total: string }[]>`
      SELECT SUM(amount_minor)::text AS total
      FROM entries
      WHERE transaction_id = ${body.transaction.id}
    `;
    expect(entrySum?.total).toBe("0");

    const aliceAcc = await request(app)
      .get(`/accounts/${alice.accountId}`)
      .set("Authorization", `Bearer ${alice.token}`);
    const bobAcc = await request(app)
      .get(`/accounts/${bob.accountId}`)
      .set("Authorization", `Bearer ${bob.token}`);
    expect((aliceAcc.body as { account: { balanceMinor: string } }).account.balanceMinor).toBe("35000");
    expect((bobAcc.body as { account: { balanceMinor: string } }).account.balanceMinor).toBe("25000");
  });

  it("rejects insufficient funds with 422 and leaves balances unchanged", async () => {
    const alice = await createFundedUser(app, "poor@example.com", "USD", "500");
    const bob = await createFundedUser(app, "rich@example.com", "USD", "1000");

    const res = await request(app)
      .post("/transfers")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({
        fromAccountId: alice.accountId,
        toAccountId: bob.accountId,
        amountMinor: 501
      });

    expect(res.status).toBe(422);
    expect((res.body as ErrorResponse).error.code).toBe("INSUFFICIENT_FUNDS");

    const [aliceRow] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE id = ${alice.accountId}
    `;
    const [bobRow] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE id = ${bob.accountId}
    `;
    expect(aliceRow?.balance_minor).toBe("500");
    expect(bobRow?.balance_minor).toBe("1000");
  });

  it("rejects same-account transfers with 400", async () => {
    const alice = await createFundedUser(app, "same@example.com", "INR", "1000");

    const res = await request(app)
      .post("/transfers")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({
        fromAccountId: alice.accountId,
        toAccountId: alice.accountId,
        amountMinor: 100
      });

    expect(res.status).toBe(400);
    expect((res.body as ErrorResponse).error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects currency mismatch with 422", async () => {
    const alice = await createFundedUser(app, "inr@example.com", "INR", "5000");
    const bob = await createFundedUser(app, "usd@example.com", "USD", "0");

    const res = await request(app)
      .post("/transfers")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({
        fromAccountId: alice.accountId,
        toAccountId: bob.accountId,
        amountMinor: 100
      });

    expect(res.status).toBe(422);
    expect((res.body as ErrorResponse).error.code).toBe("CURRENCY_MISMATCH");
  });

  it("rejects transferring from someone else's account, system account, or missing account with 404", async () => {
    const alice = await createFundedUser(app, "attacker@example.com", "INR", "5000");
    const bob = await createFundedUser(app, "victim@example.com", "INR", "5000");

    const stealRes = await request(app)
      .post("/transfers")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({
        fromAccountId: bob.accountId,
        toAccountId: alice.accountId,
        amountMinor: 1000
      });
    expect(stealRes.status).toBe(404);
    expect((stealRes.body as ErrorResponse).error.code).toBe("ACCOUNT_NOT_FOUND");

    const [systemAcc] = await db<{ id: string }[]>`
      SELECT id FROM accounts WHERE kind = 'system' AND currency = 'INR'
    `;
    if (!systemAcc) {
      throw new Error("Expected seeded INR system account");
    }

    const toSystemRes = await request(app)
      .post("/transfers")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({
        fromAccountId: alice.accountId,
        toAccountId: systemAcc.id,
        amountMinor: 100
      });
    expect(toSystemRes.status).toBe(404);

    const missingDestRes = await request(app)
      .post("/transfers")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({
        fromAccountId: alice.accountId,
        toAccountId: randomUUID(),
        amountMinor: 100
      });
    expect(missingDestRes.status).toBe(404);

    const unauthRes = await request(app).post("/transfers").send({
      fromAccountId: alice.accountId,
      toAccountId: bob.accountId,
      amountMinor: 100
    });
    expect(unauthRes.status).toBe(401);
  });

  it("executes 60 rounds of simultaneous opposing transfers (A->B and B->A) without deadlocks", async () => {
    const alice = await createFundedUser(app, "oppose-a@example.com", "INR", "100000");
    const bob = await createFundedUser(app, "oppose-b@example.com", "INR", "100000");

    const rounds = 60;
    for (let i = 0; i < rounds; i += 1) {
      const [abRes, baRes] = await Promise.all([
        request(app)
          .post("/transfers")
          .set("Authorization", `Bearer ${alice.token}`)
          .set("Idempotency-Key", randomUUID())
          .send({
            fromAccountId: alice.accountId,
            toAccountId: bob.accountId,
            amountMinor: 100
          }),
        request(app)
          .post("/transfers")
          .set("Authorization", `Bearer ${bob.token}`)
          .set("Idempotency-Key", randomUUID())
          .send({
            fromAccountId: bob.accountId,
            toAccountId: alice.accountId,
            amountMinor: 100
          })
      ]);

      expect(abRes.status).toBe(201);
      expect(baRes.status).toBe(201);
    }

    const [aliceRow] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE id = ${alice.accountId}
    `;
    const [bobRow] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE id = ${bob.accountId}
    `;
    expect(aliceRow?.balance_minor).toBe("100000");
    expect(bobRow?.balance_minor).toBe("100000");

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
  }, 30000);
});
