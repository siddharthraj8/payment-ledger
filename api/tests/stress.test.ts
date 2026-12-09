import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { promoteUserToAdmin } from "../src/db/promoteAdmin.js";
import { seedSystemAccounts } from "../src/db/seed.js";
import type { ReconcileReport } from "../src/services/reconcileService.js";
import { createTestDb, truncateAllData } from "./helpers/db.js";

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function parseStressSeed(): number {
  const raw = process.env.STRESS_SEED;
  if (!raw) {
    return 42;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid STRESS_SEED: ${raw}`);
  }
  return parsed >>> 0;
}

interface FundedAccount {
  token: string;
  accountId: string;
}

async function createFundedAccount(
  app: ReturnType<typeof createApp>,
  email: string,
  initialDepositMinor: string
): Promise<FundedAccount> {
  const authRes = await request(app).post("/auth/register").send({
    email,
    password: "Password123!"
  });
  expect(authRes.status).toBe(201);
  const { token } = authRes.body as { token: string };

  const accRes = await request(app)
    .post("/accounts")
    .set("Authorization", `Bearer ${token}`)
    .send({ name: "Stress Wallet", currency: "INR" });
  expect(accRes.status).toBe(201);
  const { account } = accRes.body as { account: { id: string } };

  const depRes = await request(app)
    .post("/deposits")
    .set("Authorization", `Bearer ${token}`)
    .set("Idempotency-Key", randomUUID())
    .send({ accountId: account.id, amountMinor: initialDepositMinor });
  expect(depRes.status).toBe(201);

  return { token, accountId: account.id };
}

describe("concurrency stress suite", () => {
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

  it("handles 100 concurrent random transfers across 5 accounts while preserving all invariants", async () => {
    const seed = parseStressSeed();
    const rng = createSeededRng(seed);
    const initialPerAccount = "10000";
    const expectedTotal = 50000n;
    const totalRequests = 100;

    const accounts: FundedAccount[] = [];
    for (let i = 0; i < 5; i += 1) {
      accounts.push(
        await createFundedAccount(app, `stress-${String(i)}@example.com`, initialPerAccount)
      );
    }

    await request(app).post("/auth/register").send({
      email: "stress-admin@example.com",
      password: "Password123!"
    });
    await promoteUserToAdmin(db, "stress-admin@example.com");
    const adminLogin = await request(app).post("/auth/login").send({
      email: "stress-admin@example.com",
      password: "Password123!"
    });
    expect(adminLogin.status).toBe(200);
    const adminToken = (adminLogin.body as { token: string }).token;

    const transferPlans = Array.from({ length: totalRequests }, () => {
      const fromIndex = Math.floor(rng() * accounts.length);
      let toIndex = Math.floor(rng() * (accounts.length - 1));
      if (toIndex >= fromIndex) {
        toIndex += 1;
      }
      const amountMinor = BigInt(500 + Math.floor(rng() * 14501)).toString();
      const from = accounts[fromIndex];
      const to = accounts[toIndex];
      if (!from || !to) {
        throw new Error("Expected valid account indices");
      }
      return {
        token: from.token,
        fromAccountId: from.accountId,
        toAccountId: to.accountId,
        amountMinor,
        idempotencyKey: randomUUID()
      };
    });

    const startTime = performance.now();
    const responses = await Promise.all(
      transferPlans.map((plan) =>
        request(app)
          .post("/transfers")
          .set("Authorization", `Bearer ${plan.token}`)
          .set("Idempotency-Key", plan.idempotencyKey)
          .send({
            fromAccountId: plan.fromAccountId,
            toAccountId: plan.toAccountId,
            amountMinor: plan.amountMinor
          })
      )
    );
    const elapsedMs = Math.round(performance.now() - startTime);

    let succeeded = 0;
    let expectedFailures = 0;
    const unexpectedStatuses: number[] = [];

    for (const res of responses) {
      if (res.status === 201) {
        succeeded += 1;
      } else if (res.status === 422) {
        const errBody = res.body as { error: { code: string } };
        expect(errBody.error.code).toBe("INSUFFICIENT_FUNDS");
        expectedFailures += 1;
      } else {
        unexpectedStatuses.push(res.status);
      }
    }

    console.log(
      `[stress] seed=${String(seed)} total=${String(totalRequests)} succeeded=${String(succeeded)} expected_failures=${String(expectedFailures)} elapsed_ms=${String(elapsedMs)}`
    );

    expect(unexpectedStatuses).toEqual([]);
    expect(succeeded).toBeGreaterThan(0);
    expect(expectedFailures).toBeGreaterThan(0);
    expect(succeeded + expectedFailures).toBe(totalRequests);

    const walletRows = await db<{ id: string; balance_minor: string }[]>`
      SELECT id, balance_minor
      FROM accounts
      WHERE kind = 'wallet'
    `;
    expect(walletRows).toHaveLength(5);

    let walletSum = 0n;
    for (const row of walletRows) {
      const balance = BigInt(row.balance_minor);
      expect(balance).toBeGreaterThanOrEqual(0n);
      walletSum += balance;
    }
    expect(walletSum).toBe(expectedTotal);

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
    } satisfies ReconcileReport);
  }, 30000);
});
