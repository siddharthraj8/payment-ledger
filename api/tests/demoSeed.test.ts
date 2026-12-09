import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { promoteUserToAdmin } from "../src/db/promoteAdmin.js";
import {
  DEFAULT_DEMO_EMAIL,
  DEFAULT_DEMO_PASSWORD,
  seedDemoData
} from "../src/db/seedDemo.js";
import { createTestDb, truncateAllData } from "./helpers/db.js";

describe("demo seed", () => {
  const db = createTestDb();
  const app = createApp({ db });

  beforeAll(async () => {
    await runMigrations(db);
  });

  beforeEach(async () => {
    await truncateAllData(db);
  });

  afterAll(async () => {
    await db.end();
  });

  it("seeds a demo user with a funded Primary Wallet and a Savings Wallet safely and idempotently", async () => {
    const first = await seedDemoData(db);
    const second = await seedDemoData(db);

    expect(second).toEqual(first);
    expect(first.email).toBe(DEFAULT_DEMO_EMAIL);

    const loginRes = await request(app).post("/auth/login").send({
      email: DEFAULT_DEMO_EMAIL,
      password: DEFAULT_DEMO_PASSWORD
    });
    expect(loginRes.status).toBe(200);
    const { token } = loginRes.body as { token: string };

    const accountsRes = await request(app)
      .get("/accounts")
      .set("Authorization", `Bearer ${token}`);
    expect(accountsRes.status).toBe(200);
    const { accounts } = accountsRes.body as {
      accounts: { id: string; name: string; currency: string; balanceMinor: string }[];
    };
    expect(accounts).toHaveLength(2);
    expect(accounts.find((acc) => acc.name === "Primary Wallet")?.balanceMinor).toBe("100000");
    expect(accounts.find((acc) => acc.name === "Savings Wallet")?.balanceMinor).toBe("0");

    await request(app).post("/auth/register").send({
      email: "admin-check@example.com",
      password: "Password123!"
    });
    await promoteUserToAdmin(db, "admin-check@example.com");
    const adminLogin = await request(app).post("/auth/login").send({
      email: "admin-check@example.com",
      password: "Password123!"
    });
    const adminToken = (adminLogin.body as { token: string }).token;

    const reconcileRes = await request(app)
      .get("/admin/reconcile")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(reconcileRes.status).toBe(200);
    expect((reconcileRes.body as { ok: boolean }).ok).toBe(true);
  });
});
