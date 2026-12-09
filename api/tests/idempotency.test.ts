import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { seedSystemAccounts } from "../src/db/seed.js";
import { requireAuth } from "../src/middleware/auth.js";
import { withIdempotency } from "../src/middleware/idempotency.js";
import { createTestDb, truncateAllData } from "./helpers/db.js";

interface ErrorResponse {
  error: {
    code: string;
    message: string;
    requestId: string;
  };
}

interface TransferResponse {
  transaction: {
    id: string;
    type: string;
  };
  entries: {
    id: string;
    accountId: string;
    amountMinor: string;
  }[];
  balanceMinor: string;
}

async function createFundedUser(
  app: ReturnType<typeof createApp>,
  email: string,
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
    .send({ name: "INR Wallet", currency: "INR" });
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

describe("idempotency", () => {
  const db = createTestDb();
  let holdStarted!: () => void;
  let releaseHold!: () => void;
  let shouldFailMidway = false;

  const app = createApp({
    db,
    configureTestRoutes: (expressApp) => {
      expressApp.post(
        "/test-inflight",
        requireAuth,
        withIdempotency(db, async () => {
          holdStarted();
          await new Promise<void>((resolve) => {
            releaseHold = resolve;
          });
          return { statusCode: 201, body: { ok: true } };
        })
      );

      expressApp.post(
        "/test-flaky",
        requireAuth,
        withIdempotency(db, () => {
          if (shouldFailMidway) {
            return Promise.reject(new Error("Simulated mid-flight failure"));
          }
          return Promise.resolve({ statusCode: 201, body: { recovered: true } });
        })
      );

      expressApp.post(
        "/test-stale",
        requireAuth,
        withIdempotency(
          db,
          () => Promise.resolve({ statusCode: 201, body: { reclaimed: true } }),
          { staleInProgressMs: 50 }
        )
      );
    }
  });

  beforeAll(async () => {
    await runMigrations(db);
  });

  beforeEach(async () => {
    await truncateAllData(db);
    await seedSystemAccounts(db);
    shouldFailMidway = false;
  });

  afterAll(async () => {
    await db.end();
  });

  it("handles 10 parallel identical transfers by creating exactly one transaction and replaying the stored response", async () => {
    const alice = await createFundedUser(app, "parallel-a@example.com", "50000");
    const bob = await createFundedUser(app, "parallel-b@example.com", "0");
    const key = "transfer-parallel-1";
    const payload = {
      fromAccountId: alice.accountId,
      toAccountId: bob.accountId,
      amountMinor: 10000,
      description: "Parallel safe"
    };

    const parallelResponses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post("/transfers")
          .set("Authorization", `Bearer ${alice.token}`)
          .set("Idempotency-Key", key)
          .send(payload)
      )
    );

    const createdResponses = parallelResponses.filter((res) => res.status === 201);
    const inProgressResponses = parallelResponses.filter((res) => res.status === 409);

    expect(createdResponses.length).toBeGreaterThanOrEqual(1);
    expect(createdResponses.length + inProgressResponses.length).toBe(10);

    const firstBody = createdResponses[0]?.body as TransferResponse;
    for (const created of createdResponses) {
      expect(created.body).toEqual(firstBody);
    }

    const [transferCount] = await db<{ count: string }[]>`
      SELECT COUNT(*)::text AS count FROM transactions WHERE type = 'transfer'
    `;
    expect(transferCount?.count).toBe("1");

    const [aliceRow] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE id = ${alice.accountId}
    `;
    const [bobRow] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE id = ${bob.accountId}
    `;
    expect(aliceRow?.balance_minor).toBe("40000");
    expect(bobRow?.balance_minor).toBe("10000");

    const replayResponses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post("/transfers")
          .set("Authorization", `Bearer ${alice.token}`)
          .set("Idempotency-Key", key)
          .send({
            description: "Parallel safe",
            amountMinor: 10000,
            toAccountId: bob.accountId,
            fromAccountId: alice.accountId
          })
      )
    );
    for (const replay of replayResponses) {
      expect(replay.status).toBe(201);
      expect(replay.body).toEqual(firstBody);
    }
  });

  it("replays deposits and withdrawals and rejects reused key with different body or endpoint with 422", async () => {
    const alice = await createFundedUser(app, "reuse@example.com", "0");
    const depositKey = "deposit-key-1";

    const firstDeposit = await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", depositKey)
      .send({ accountId: alice.accountId, amountMinor: 5000 });
    expect(firstDeposit.status).toBe(201);

    const replayDeposit = await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", depositKey)
      .send({ amountMinor: 5000, accountId: alice.accountId });
    expect(replayDeposit.status).toBe(201);
    expect(replayDeposit.body).toEqual(firstDeposit.body);

    const diffBodyRes = await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", depositKey)
      .send({ accountId: alice.accountId, amountMinor: 9999 });
    expect(diffBodyRes.status).toBe(422);
    expect((diffBodyRes.body as ErrorResponse).error.code).toBe("IDEMPOTENCY_KEY_REUSED");

    const diffEndpointRes = await request(app)
      .post("/withdrawals")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", depositKey)
      .send({ accountId: alice.accountId, amountMinor: 5000 });
    expect(diffEndpointRes.status).toBe(422);
    expect((diffEndpointRes.body as ErrorResponse).error.code).toBe("IDEMPOTENCY_KEY_REUSED");

    const withdrawKey = "withdraw-key-1";
    const firstWithdraw = await request(app)
      .post("/withdrawals")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", withdrawKey)
      .send({ accountId: alice.accountId, amountMinor: 1200 });
    const replayWithdraw = await request(app)
      .post("/withdrawals")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", withdrawKey)
      .send({ accountId: alice.accountId, amountMinor: 1200 });
    expect(firstWithdraw.status).toBe(201);
    expect(replayWithdraw.status).toBe(201);
    expect(replayWithdraw.body).toEqual(firstWithdraw.body);

    const [aliceRow] = await db<{ balance_minor: string }[]>`
      SELECT balance_minor FROM accounts WHERE id = ${alice.accountId}
    `;
    expect(aliceRow?.balance_minor).toBe("3800");
  });

  it("returns 409 for an in-flight duplicate and replays 201 after the first completes", async () => {
    const alice = await createFundedUser(app, "inflight@example.com", "0");
    const startedPromise = new Promise<void>((resolve) => {
      holdStarted = resolve;
    });

    const inFlightReq = request(app)
      .post("/test-inflight")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", "hold-1")
      .send({ step: 1 })
      .then((res) => res);

    await startedPromise;

    const duplicateWhileRunning = await request(app)
      .post("/test-inflight")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", "hold-1")
      .send({ step: 1 });
    expect(duplicateWhileRunning.status).toBe(409);
    expect((duplicateWhileRunning.body as ErrorResponse).error.code).toBe("IDEMPOTENCY_IN_PROGRESS");

    releaseHold();
    const firstDone = await inFlightReq;
    expect(firstDone.status).toBe(201);
    expect(firstDone.body).toEqual({ ok: true });

    const replayAfterDone = await request(app)
      .post("/test-inflight")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", "hold-1")
      .send({ step: 1 });
    expect(replayAfterDone.status).toBe(201);
    expect(replayAfterDone.body).toEqual({ ok: true });
  });

  it("returns 400 when Idempotency-Key header is missing or blank", async () => {
    const alice = await createFundedUser(app, "missing@example.com", "5000");

    for (const path of ["/deposits", "/withdrawals", "/transfers"]) {
      const missingRes = await request(app)
        .post(path)
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ accountId: alice.accountId, amountMinor: 100 });
      expect(missingRes.status).toBe(400);
      expect((missingRes.body as ErrorResponse).error.code).toBe("MISSING_IDEMPOTENCY_KEY");

      const blankRes = await request(app)
        .post(path)
        .set("Authorization", `Bearer ${alice.token}`)
        .set("Idempotency-Key", "   ")
        .send({ accountId: alice.accountId, amountMinor: 100 });
      expect(blankRes.status).toBe(400);
      expect((blankRes.body as ErrorResponse).error.code).toBe("INVALID_IDEMPOTENCY_KEY");
    }
  });

  it("cleans up failed claims so retries succeed after mid-flight or business errors and recovers stale locks", async () => {
    const alice = await createFundedUser(app, "failure@example.com", "0");

    shouldFailMidway = true;
    const failedRes = await request(app)
      .post("/test-flaky")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", "flaky-1")
      .send({ attempt: 1 });
    expect(failedRes.status).toBe(500);

    shouldFailMidway = false;
    const retriedRes = await request(app)
      .post("/test-flaky")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", "flaky-1")
      .send({ attempt: 1 });
    expect(retriedRes.status).toBe(201);
    expect(retriedRes.body).toEqual({ recovered: true });

    const withdrawKey = "retry-after-topup";
    const overdraftRes = await request(app)
      .post("/withdrawals")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", withdrawKey)
      .send({ accountId: alice.accountId, amountMinor: 500 });
    expect(overdraftRes.status).toBe(422);

    await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 1000 });

    const retriedWithdraw = await request(app)
      .post("/withdrawals")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", withdrawKey)
      .send({ accountId: alice.accountId, amountMinor: 500 });
    expect(retriedWithdraw.status).toBe(201);

    const staleHash = await request(app)
      .post("/test-stale")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", "stale-1")
      .send({ item: 1 });
    expect(staleHash.status).toBe(201);

    await db`
      UPDATE idempotency_keys
      SET status_code = NULL,
          response_body = NULL,
          created_at = now() - interval '10 seconds'
      WHERE user_id = ${alice.userId} AND key = 'stale-1'
    `;

    const reclaimedRes = await request(app)
      .post("/test-stale")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", "stale-1")
      .send({ item: 1 });
    expect(reclaimedRes.status).toBe(201);
    expect(reclaimedRes.body).toEqual({ reclaimed: true });
  });

  it("scopes idempotency keys per user", async () => {
    const alice = await createFundedUser(app, "scope-a@example.com", "0");
    const bob = await createFundedUser(app, "scope-b@example.com", "0");
    const sharedKey = "same-key-different-users";

    const aliceRes = await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", sharedKey)
      .send({ accountId: alice.accountId, amountMinor: 1000 });
    const bobRes = await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${bob.token}`)
      .set("Idempotency-Key", sharedKey)
      .send({ accountId: bob.accountId, amountMinor: 2000 });

    expect(aliceRes.status).toBe(201);
    expect(bobRes.status).toBe(201);
    expect((aliceRes.body as { balanceMinor: string }).balanceMinor).toBe("1000");
    expect((bobRes.body as { balanceMinor: string }).balanceMinor).toBe("2000");
  });
});
