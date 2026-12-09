import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { seedSystemAccounts } from "../src/db/seed.js";
import { postEntries } from "../src/services/ledgerService.js";
import { createTestDb, truncateAllData } from "./helpers/db.js";

interface TxResponse {
  transaction: {
    id: string;
    type: string;
    reversesId: string | null;
    description: string | null;
  };
  entries: {
    id: string;
    transactionId: string;
    accountId: string;
    amountMinor: string;
  }[];
  balanceMinor?: string;
}

interface HistoryResponse {
  items: {
    entryId: string;
    transactionId: string;
    type: string;
    amountMinor: string;
    description: string | null;
    reversesId: string | null;
    createdAt: string;
  }[];
  nextCursor: string | null;
}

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
  const { user, token } = authRes.body as { user: { id: string }; token: string };

  const accRes = await request(app)
    .post("/accounts")
    .set("Authorization", `Bearer ${token}`)
    .send({ name: `${currency} Wallet`, currency });
  expect(accRes.status).toBe(201);
  const { account } = accRes.body as { account: { id: string } };

  return { userId: user.id, token, accountId: account.id };
}

describe("reversals and transaction history", () => {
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

  it("reverses a deposit and a transfer, restoring balances and summing entries to zero", async () => {
    const alice = await createUserWallet(app, "alice@example.com", "INR");
    const bob = await createUserWallet(app, "bob@example.com", "INR");

    const depRes = await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 10000 });
    expect(depRes.status).toBe(201);
    const depositTxId = (depRes.body as TxResponse).transaction.id;

    const revDepRes = await request(app)
      .post(`/transactions/${depositTxId}/reverse`)
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ description: "Wrong top-up" });
    expect(revDepRes.status).toBe(201);
    const revDepBody = revDepRes.body as TxResponse;
    expect(revDepBody.transaction.type).toBe("reversal");
    expect(revDepBody.transaction.reversesId).toBe(depositTxId);

    const [aliceAfterDepRev] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE id = ${alice.accountId}
    `;
    const [systemAfterDepRev] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE kind = 'system' AND currency = 'INR'
    `;
    expect(aliceAfterDepRev?.balance_minor).toBe("0");
    expect(systemAfterDepRev?.balance_minor).toBe("0");

    await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 25000 });

    const transferRes = await request(app)
      .post("/transfers")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ fromAccountId: alice.accountId, toAccountId: bob.accountId, amountMinor: 8000 });
    expect(transferRes.status).toBe(201);
    const transferTxId = (transferRes.body as TxResponse).transaction.id;

    const revTransferRes = await request(app)
      .post(`/transactions/${transferTxId}/reverse`)
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({});
    expect(revTransferRes.status).toBe(201);

    const [aliceFinal] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE id = ${alice.accountId}
    `;
    const [bobFinal] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE id = ${bob.accountId}
    `;
    expect(aliceFinal?.balance_minor).toBe("25000");
    expect(bobFinal?.balance_minor).toBe("0");

    const unbalancedTxs = await db<{ transaction_id: string }[]>`
      SELECT transaction_id
      FROM entries
      GROUP BY transaction_id
      HAVING SUM(amount_minor) <> 0
    `;
    expect(unbalancedTxs).toHaveLength(0);
  });

  it("allows reversal of a withdrawal even when system account goes negative (rule 8)", async () => {
    const alice = await createUserWallet(app, "wdr-rev@example.com", "USD");

    await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 5000 });

    const wdrRes = await request(app)
      .post("/withdrawals")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 2000 });
    expect(wdrRes.status).toBe(201);
    const wdrTxId = (wdrRes.body as TxResponse).transaction.id;

    const revWdrRes = await request(app)
      .post(`/transactions/${wdrTxId}/reverse`)
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send();
    expect(revWdrRes.status).toBe(201);

    const [aliceRow] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE id = ${alice.accountId}
    `;
    const [systemRow] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE kind = 'system' AND currency = 'USD'
    `;
    expect(aliceRow?.balance_minor).toBe("5000");
    expect(systemRow?.balance_minor).toBe("-5000");
  });

  it("rejects second reversal (sequential and concurrent) and rejects reversing a reversal", async () => {
    const alice = await createUserWallet(app, "twice@example.com", "INR");

    const depRes = await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 1000 });
    const txId = (depRes.body as TxResponse).transaction.id;

    const first = await request(app)
      .post(`/transactions/${txId}/reverse`)
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send();
    expect(first.status).toBe(201);
    const reversalTxId = (first.body as TxResponse).transaction.id;

    const second = await request(app)
      .post(`/transactions/${txId}/reverse`)
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send();
    expect(second.status).toBe(422);
    expect((second.body as ErrorResponse).error.code).toBe("ALREADY_REVERSED");

    const reverseTheReversal = await request(app)
      .post(`/transactions/${reversalTxId}/reverse`)
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send();
    expect(reverseTheReversal.status).toBe(422);
    expect((reverseTheReversal.body as ErrorResponse).error.code).toBe("CANNOT_REVERSE_REVERSAL");

    const dep2Res = await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 2000 });
    const tx2Id = (dep2Res.body as TxResponse).transaction.id;

    const [p1, p2] = await Promise.all([
      request(app)
        .post(`/transactions/${tx2Id}/reverse`)
        .set("Authorization", `Bearer ${alice.token}`)
        .set("Idempotency-Key", randomUUID())
        .send(),
      request(app)
        .post(`/transactions/${tx2Id}/reverse`)
        .set("Authorization", `Bearer ${alice.token}`)
        .set("Idempotency-Key", randomUUID())
        .send()
    ]);
    const statuses = [p1.status, p2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 422]);
  });

  it("rejects a reversal that would push a wallet negative (rule 8)", async () => {
    const alice = await createUserWallet(app, "rev-overdraw-a@example.com", "INR");
    const bob = await createUserWallet(app, "rev-overdraw-b@example.com", "INR");

    await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 1000 });

    const transferRes = await request(app)
      .post("/transfers")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ fromAccountId: alice.accountId, toAccountId: bob.accountId, amountMinor: 1000 });
    const transferId = (transferRes.body as TxResponse).transaction.id;

    await request(app)
      .post("/withdrawals")
      .set("Authorization", `Bearer ${bob.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: bob.accountId, amountMinor: 600 });

    const revRes = await request(app)
      .post(`/transactions/${transferId}/reverse`)
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send();
    expect(revRes.status).toBe(422);
    expect((revRes.body as ErrorResponse).error.code).toBe("INSUFFICIENT_FUNDS");

    const [aliceRow] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE id = ${alice.accountId}
    `;
    const [bobRow] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE id = ${bob.accountId}
    `;
    expect(aliceRow?.balance_minor).toBe("0");
    expect(bobRow?.balance_minor).toBe("400");
  });

  it("rejects reversing another user's transaction and integrates with idempotency", async () => {
    const alice = await createUserWallet(app, "owner@example.com", "INR");
    const bob = await createUserWallet(app, "intruder@example.com", "INR");

    const depRes = await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 3000 });
    const txId = (depRes.body as TxResponse).transaction.id;

    const bobAttempt = await request(app)
      .post(`/transactions/${txId}/reverse`)
      .set("Authorization", `Bearer ${bob.token}`)
      .set("Idempotency-Key", randomUUID())
      .send();
    expect(bobAttempt.status).toBe(404);
    expect((bobAttempt.body as ErrorResponse).error.code).toBe("TRANSACTION_NOT_FOUND");

    const missingHeader = await request(app)
      .post(`/transactions/${txId}/reverse`)
      .set("Authorization", `Bearer ${alice.token}`)
      .send();
    expect(missingHeader.status).toBe(400);
    expect((missingHeader.body as ErrorResponse).error.code).toBe("MISSING_IDEMPOTENCY_KEY");

    const idempKey = "reverse-idemp-1";
    const first = await request(app)
      .post(`/transactions/${txId}/reverse`)
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", idempKey)
      .send({ description: "Undo" });
    const replay = await request(app)
      .post(`/transactions/${txId}/reverse`)
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", idempKey)
      .send({ description: "Undo" });
    const mismatch = await request(app)
      .post(`/transactions/${txId}/reverse`)
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", idempKey)
      .send({ description: "Different reason" });

    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    expect(mismatch.status).toBe(422);
    expect((mismatch.body as ErrorResponse).error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("paginates 60 rows (including identical timestamps) without duplicates or gaps and enforces filters and ownership", async () => {
    const alice = await createUserWallet(app, "history-a@example.com", "INR");
    const bob = await createUserWallet(app, "history-b@example.com", "INR");

    const [systemAcc] = await db<{ id: string }[]>`
      SELECT id FROM accounts WHERE kind = 'system' AND currency = 'INR'
    `;
    if (!systemAcc) {
      throw new Error("Expected seeded INR system account");
    }

    await db.begin(async (tx) => {
      for (let i = 0; i < 30; i += 1) {
        await postEntries(
          tx,
          [
            { accountId: systemAcc.id, amountMinor: -100n },
            { accountId: alice.accountId, amountMinor: 100n }
          ],
          { type: "deposit", createdBy: alice.userId, description: `Batch deposit ${String(i)}` }
        );
      }
    });

    for (let i = 0; i < 20; i += 1) {
      const trRes = await request(app)
        .post("/transfers")
        .set("Authorization", `Bearer ${alice.token}`)
        .set("Idempotency-Key", randomUUID())
        .send({
          fromAccountId: alice.accountId,
          toAccountId: bob.accountId,
          amountMinor: 50,
          description: `Transfer ${String(i)}`
        });
      expect(trRes.status).toBe(201);
    }

    for (let i = 0; i < 10; i += 1) {
      const wdrRes = await request(app)
        .post("/withdrawals")
        .set("Authorization", `Bearer ${alice.token}`)
        .set("Idempotency-Key", randomUUID())
        .send({
          accountId: alice.accountId,
          amountMinor: 25,
          description: `Withdraw ${String(i)}`
        });
      expect(wdrRes.status).toBe(201);
    }

    const dbOrder = await db<{ id: string }[]>`
      SELECT id
      FROM entries
      WHERE account_id = ${alice.accountId}
      ORDER BY created_at DESC, id DESC
    `;
    expect(dbOrder).toHaveLength(60);

    const collectedIds: string[] = [];
    let cursor: string | null = null;
    let pages = 0;

    do {
      const queryUrl = cursor
        ? `/accounts/${alice.accountId}/transactions?limit=11&cursor=${encodeURIComponent(cursor)}`
        : `/accounts/${alice.accountId}/transactions?limit=11`;
      const pageRes = await request(app)
        .get(queryUrl)
        .set("Authorization", `Bearer ${alice.token}`);
      expect(pageRes.status).toBe(200);

      const pageBody = pageRes.body as HistoryResponse;
      expect(pageBody.items.length).toBeLessThanOrEqual(11);
      for (const item of pageBody.items) {
        collectedIds.push(item.entryId);
      }
      cursor = pageBody.nextCursor;
      pages += 1;
    } while (cursor !== null);

    expect(pages).toBe(6);
    expect(collectedIds).toHaveLength(60);
    expect(new Set(collectedIds).size).toBe(60);
    expect(collectedIds).toEqual(dbOrder.map((row) => row.id));

    const transfersOnly = await request(app)
      .get(`/accounts/${alice.accountId}/transactions?type=transfer&limit=100`)
      .set("Authorization", `Bearer ${alice.token}`);
    expect(transfersOnly.status).toBe(200);
    const transfersBody = transfersOnly.body as HistoryResponse;
    expect(transfersBody.items).toHaveLength(20);
    expect(transfersBody.items.every((item) => item.type === "transfer")).toBe(true);
    expect(transfersBody.nextCursor).toBeNull();

    const futureFrom = new Date(Date.now() + 60_000).toISOString();
    const emptyFuture = await request(app)
      .get(`/accounts/${alice.accountId}/transactions?from=${encodeURIComponent(futureFrom)}`)
      .set("Authorization", `Bearer ${alice.token}`);
    expect(emptyFuture.status).toBe(200);
    expect((emptyFuture.body as HistoryResponse).items).toHaveLength(0);

    const pastTo = new Date(Date.now() + 60_000).toISOString();
    const allInRange = await request(app)
      .get(`/accounts/${alice.accountId}/transactions?to=${encodeURIComponent(pastTo)}&limit=100`)
      .set("Authorization", `Bearer ${alice.token}`);
    expect(allInRange.status).toBe(200);
    expect((allInRange.body as HistoryResponse).items).toHaveLength(60);

    const overLimit = await request(app)
      .get(`/accounts/${alice.accountId}/transactions?limit=101`)
      .set("Authorization", `Bearer ${alice.token}`);
    expect(overLimit.status).toBe(400);

    const badCursor = await request(app)
      .get(`/accounts/${alice.accountId}/transactions?cursor=not-valid`)
      .set("Authorization", `Bearer ${alice.token}`);
    expect(badCursor.status).toBe(400);
    expect((badCursor.body as ErrorResponse).error.code).toBe("INVALID_CURSOR");

    const crossOwner = await request(app)
      .get(`/accounts/${alice.accountId}/transactions`)
      .set("Authorization", `Bearer ${bob.token}`);
    expect(crossOwner.status).toBe(404);
    expect((crossOwner.body as ErrorResponse).error.code).toBe("ACCOUNT_NOT_FOUND");
  });
});
