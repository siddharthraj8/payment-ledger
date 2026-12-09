import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { seedSystemAccounts } from "../src/db/seed.js";
import { createTestDb, truncateAllData } from "./helpers/db.js";

interface AccountResponse {
  account: {
    id: string;
    userId: string;
    name: string;
    kind: string;
    currency: string;
    balanceMinor: string;
    createdAt: string;
  };
}

interface AccountsListResponse {
  accounts: AccountResponse["account"][];
}

interface ErrorResponse {
  error: {
    code: string;
    message: string;
    requestId: string;
  };
}

async function registerUser(app: ReturnType<typeof createApp>, email: string) {
  const response = await request(app).post("/auth/register").send({
    email,
    password: "Password123!"
  });
  expect(response.status).toBe(201);
  return response.body as { user: { id: string; email: string }; token: string };
}

describe("accounts", () => {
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

  it("creates wallet accounts starting at zero integer-string balance", async () => {
    const alice = await registerUser(app, "alice@example.com");

    const response = await request(app)
      .post("/accounts")
      .set("Authorization", `Bearer ${alice.token}`)
      .send({ name: "  Primary INR  ", currency: "INR" });

    expect(response.status).toBe(201);
    const body = response.body as AccountResponse;
    expect(body.account.userId).toBe(alice.user.id);
    expect(body.account.name).toBe("Primary INR");
    expect(body.account.kind).toBe("wallet");
    expect(body.account.currency).toBe("INR");
    expect(body.account.balanceMinor).toBe("0");
    expect(typeof body.account.balanceMinor).toBe("string");
    expect(body.account.balanceMinor).toMatch(/^\d+$/);
  });

  it("scopes listing and single account lookup strictly to the owner and returns 404 across users", async () => {
    const userA = await registerUser(app, "usera@example.com");
    const userB = await registerUser(app, "userb@example.com");

    const createARes = await request(app)
      .post("/accounts")
      .set("Authorization", `Bearer ${userA.token}`)
      .send({ name: "User A USD", currency: "USD" });
    const createBRes = await request(app)
      .post("/accounts")
      .set("Authorization", `Bearer ${userB.token}`)
      .send({ name: "User B EUR", currency: "EUR" });

    expect(createARes.status).toBe(201);
    expect(createBRes.status).toBe(201);

    const accountA = (createARes.body as AccountResponse).account;
    const accountB = (createBRes.body as AccountResponse).account;

    const listARes = await request(app)
      .get("/accounts")
      .set("Authorization", `Bearer ${userA.token}`);
    expect(listARes.status).toBe(200);
    const listA = listARes.body as AccountsListResponse;
    expect(listA.accounts).toHaveLength(1);
    expect(listA.accounts[0]?.id).toBe(accountA.id);

    const listBRes = await request(app)
      .get("/accounts")
      .set("Authorization", `Bearer ${userB.token}`);
    expect(listBRes.status).toBe(200);
    const listB = listBRes.body as AccountsListResponse;
    expect(listB.accounts).toHaveLength(1);
    expect(listB.accounts[0]?.id).toBe(accountB.id);

    const ownARes = await request(app)
      .get(`/accounts/${accountA.id}`)
      .set("Authorization", `Bearer ${userA.token}`);
    expect(ownARes.status).toBe(200);
    expect((ownARes.body as AccountResponse).account.id).toBe(accountA.id);

    const crossABRes = await request(app)
      .get(`/accounts/${accountB.id}`)
      .set("Authorization", `Bearer ${userA.token}`);
    expect(crossABRes.status).toBe(404);
    expect((crossABRes.body as ErrorResponse).error.code).toBe("ACCOUNT_NOT_FOUND");

    const crossBARes = await request(app)
      .get(`/accounts/${accountA.id}`)
      .set("Authorization", `Bearer ${userB.token}`);
    expect(crossBARes.status).toBe(404);
    expect((crossBARes.body as ErrorResponse).error.code).toBe("ACCOUNT_NOT_FOUND");
  });

  it("returns 404 for unknown UUID or system account and 400 for invalid UUID", async () => {
    const alice = await registerUser(app, "alice2@example.com");

    const missingRes = await request(app)
      .get(`/accounts/${randomUUID()}`)
      .set("Authorization", `Bearer ${alice.token}`);
    expect(missingRes.status).toBe(404);

    const [systemAccount] = await db<{ id: string }[]>`
      SELECT id FROM accounts WHERE kind = 'system' LIMIT 1
    `;
    if (!systemAccount) {
      throw new Error("Expected seeded system account");
    }

    const systemRes = await request(app)
      .get(`/accounts/${systemAccount.id}`)
      .set("Authorization", `Bearer ${alice.token}`);
    expect(systemRes.status).toBe(404);

    const malformedRes = await request(app)
      .get("/accounts/not-a-uuid")
      .set("Authorization", `Bearer ${alice.token}`);
    expect(malformedRes.status).toBe(400);
    expect((malformedRes.body as ErrorResponse).error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects invalid currency codes and invalid account names with 400", async () => {
    const alice = await registerUser(app, "alice3@example.com");

    for (const currency of ["GBP", "inr", "US", "EURO", "", 123]) {
      const response = await request(app)
        .post("/accounts")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ name: "Test Wallet", currency });
      expect(response.status).toBe(400);
      expect((response.body as ErrorResponse).error.code).toBe("VALIDATION_ERROR");
    }

    const emptyNameRes = await request(app)
      .post("/accounts")
      .set("Authorization", `Bearer ${alice.token}`)
      .send({ name: "   ", currency: "INR" });
    expect(emptyNameRes.status).toBe(400);
    expect((emptyNameRes.body as ErrorResponse).error.code).toBe("VALIDATION_ERROR");
  });

  it("preserves full bigint precision as integer strings", async () => {
    const alice = await registerUser(app, "bigint@example.com");
    const largeInt = "9007199254740993";

    const [inserted] = await db<{ id: string }[]>`
      INSERT INTO accounts (user_id, name, kind, currency, balance_minor)
      VALUES (${alice.user.id}, 'Large Balance', 'wallet', 'USD', ${largeInt})
      RETURNING id
    `;
    if (!inserted) {
      throw new Error("Expected inserted account");
    }

    const response = await request(app)
      .get(`/accounts/${inserted.id}`)
      .set("Authorization", `Bearer ${alice.token}`);
    expect(response.status).toBe(200);
    expect((response.body as AccountResponse).account.balanceMinor).toBe(largeInt);
  });

  it("requires authentication on all account endpoints", async () => {
    const postRes = await request(app).post("/accounts").send({ name: "Main", currency: "INR" });
    const listRes = await request(app).get("/accounts");
    const getRes = await request(app).get(`/accounts/${randomUUID()}`);

    expect(postRes.status).toBe(401);
    expect(listRes.status).toBe(401);
    expect(getRes.status).toBe(401);
  });
});
