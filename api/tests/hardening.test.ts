import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { seedSystemAccounts } from "../src/db/seed.js";
import { createPositiveMinorAmountSchema } from "../src/lib/money.js";
import { setupGracefulShutdown } from "../src/lib/shutdown.js";
import { createTestDb, truncateAllData } from "./helpers/db.js";

interface ErrorResponse {
  error: {
    code: string;
    message: string;
    requestId: string;
  };
}

function assertErrorShape(res: request.Response, expectedStatus: number, expectedCode: string) {
  expect(res.status).toBe(expectedStatus);
  const body = res.body as ErrorResponse;
  expect(Object.keys(body)).toEqual(["error"]);
  expect(Object.keys(body.error).sort()).toEqual(["code", "message", "requestId"]);
  expect(body.error.code).toBe(expectedCode);
  expect(typeof body.error.message).toBe("string");
  expect(body.error.message.length).toBeGreaterThan(0);
  expect(body.error.requestId).toBe(res.headers["x-request-id"]);
  expect(JSON.stringify(body)).not.toContain("stack");
}

async function createUserAndAccount(app: ReturnType<typeof createApp>, email: string) {
  const authRes = await request(app).post("/auth/register").send({
    email,
    password: "Password123!"
  });
  expect(authRes.status).toBe(201);
  const { user, token } = authRes.body as { user: { id: string }; token: string };

  const accRes = await request(app)
    .post("/accounts")
    .set("Authorization", `Bearer ${token}`)
    .send({ name: "Main", currency: "INR" });
  expect(accRes.status).toBe(201);
  const { account } = accRes.body as { account: { id: string } };

  return { userId: user.id, token, accountId: account.id };
}

describe("hardening", () => {
  const db = createTestDb();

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

  it("rate limits write endpoints with 429 and Retry-After while allowing reads and other users", async () => {
    const setupApp = createApp({ db });
    const alice = await createUserAndAccount(setupApp, "rate-a@example.com");
    const bob = await createUserAndAccount(setupApp, "rate-b@example.com");

    const limitedApp = createApp({
      db,
      rateLimit: { windowMs: 60_000, maxRequests: 3 }
    });

    for (let i = 0; i < 3; i += 1) {
      const okRes = await request(limitedApp)
        .post("/deposits")
        .set("Authorization", `Bearer ${alice.token}`)
        .set("Idempotency-Key", randomUUID())
        .send({ accountId: alice.accountId, amountMinor: 100 });
      expect(okRes.status).toBe(201);
    }

    const blockedRes = await request(limitedApp)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 100 });

    assertErrorShape(blockedRes, 429, "RATE_LIMITED");
    const retryAfter = Number(blockedRes.headers["retry-after"]);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);

    const readRes = await request(limitedApp)
      .get("/accounts")
      .set("Authorization", `Bearer ${alice.token}`);
    expect(readRes.status).toBe(200);

    const bobRes = await request(limitedApp)
      .post("/deposits")
      .set("Authorization", `Bearer ${bob.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: bob.accountId, amountMinor: 100 });
    expect(bobRes.status).toBe(201);
  });

  it("uses consistent Section 7 error format across validation, auth, business, 404, and production 500 errors without leaking stacks", async () => {
    const prodApp = createApp({
      db,
      nodeEnv: "production",
      configureTestRoutes: (expressApp) => {
        expressApp.get("/boom", () => {
          throw new Error("Sensitive internal DB failure details");
        });
      }
    });

    const alice = await createUserAndAccount(prodApp, "errors@example.com");

    const validationRes = await request(prodApp)
      .post("/accounts")
      .set("Authorization", `Bearer ${alice.token}`)
      .send({ name: "Bad", currency: "GBP" });
    assertErrorShape(validationRes, 400, "VALIDATION_ERROR");

    const unauthRes = await request(prodApp).get("/accounts");
    assertErrorShape(unauthRes, 401, "UNAUTHORIZED");

    const forbiddenRes = await request(prodApp)
      .get("/admin/reconcile")
      .set("Authorization", `Bearer ${alice.token}`);
    assertErrorShape(forbiddenRes, 403, "FORBIDDEN");

    const businessRes = await request(prodApp)
      .post("/withdrawals")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: 500 });
    assertErrorShape(businessRes, 422, "INSUFFICIENT_FUNDS");

    const notFoundRes = await request(prodApp).get("/missing-route");
    assertErrorShape(notFoundRes, 404, "NOT_FOUND");

    const boomRes = await request(prodApp).get("/boom");
    assertErrorShape(boomRes, 500, "INTERNAL_ERROR");
    expect((boomRes.body as ErrorResponse).error.message).toBe("Internal server error");
    expect(JSON.stringify(boomRes.body)).not.toContain("Sensitive internal DB");
  });

  it("enforces maximum transaction amount limit", async () => {
    const app = createApp({ db });
    const alice = await createUserAndAccount(app, "max@example.com");

    const tooBigRes = await request(app)
      .post("/deposits")
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({ accountId: alice.accountId, amountMinor: "10000000000000001" });
    assertErrorShape(tooBigRes, 400, "VALIDATION_ERROR");

    const cappedSchema = createPositiveMinorAmountSchema(5000n);
    expect(cappedSchema.parse(5000)).toBe(5000n);
    expect(() => cappedSchema.parse(5001)).toThrow(/maximum transaction limit/);
    expect(() => cappedSchema.parse("5001")).toThrow(/maximum transaction limit/);
  });

  it("generates/preserves requestId and logs every request without sensitive data", async () => {
    const app = createApp({ db });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const secretPassword = "VerySecretPassword999!";

    try {
      const regRes = await request(app)
        .post("/auth/register")
        .set("X-Request-Id", "custom-req-id-123")
        .send({ email: "logging@example.com", password: secretPassword });
      expect(regRes.status).toBe(201);
      expect(regRes.headers["x-request-id"]).toBe("custom-req-id-123");

      const { token } = regRes.body as { token: string };

      const listRes = await request(app)
        .get("/accounts")
        .set("Authorization", `Bearer ${token}`);
      expect(listRes.status).toBe(200);
      expect(typeof listRes.headers["x-request-id"]).toBe("string");

      const allLogLines = logSpy.mock.calls.map((args) => String(args[0]));
      expect(allLogLines.some((line) => line.includes("custom-req-id-123"))).toBe(true);
      expect(allLogLines.some((line) => line.includes(String(listRes.headers["x-request-id"])))).toBe(true);

      const joinedLogs = allLogLines.join("\n");
      expect(joinedLogs).not.toContain(secretPassword);
      expect(joinedLogs).not.toContain(token);
      expect(joinedLogs).not.toContain("Bearer");
      expect(joinedLogs).not.toContain("password");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("gracefully finishes in-flight requests and closes DB pool on shutdown", async () => {
    const dedicatedDb = createTestDb();
    let notifyStarted!: () => void;
    let finishInFlight!: () => void;

    const startedPromise = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });

    const app = createApp({
      db: dedicatedDb,
      configureTestRoutes: (expressApp) => {
        expressApp.get("/slow-op", async (_req, res) => {
          notifyStarted();
          await new Promise<void>((resolve) => {
            finishInFlight = resolve;
          });
          res.status(200).json({ finished: true });
        });
      }
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const srv = app.listen(0, "127.0.0.1", () => {
        resolve(srv);
      });
    });

    const exitCodes: number[] = [];
    const shutdown = setupGracefulShutdown({
      server,
      db: dedicatedDb,
      onExit: (code) => {
        exitCodes.push(code);
      }
    });

    const address = server.address() as AddressInfo;
    const responsePromise = fetch(`http://127.0.0.1:${String(address.port)}/slow-op`).then(
      async (res) => ({
        status: res.status,
        body: (await res.json()) as { finished: boolean }
      })
    );

    await startedPromise;
    const shutdownPromise = shutdown("SIGTERM");

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(exitCodes).toEqual([]);

    finishInFlight();

    const [response] = await Promise.all([responsePromise, shutdownPromise]);
    expect(response).toEqual({ status: 200, body: { finished: true } });
    expect(exitCodes).toEqual([0]);
    expect(server.listening).toBe(false);
  });

  it("sets CORS headers for configured origins and handles OPTIONS preflight", async () => {
    const app = createApp({ db, corsOrigin: "http://localhost:5173,https://ledger.example.com" });

    const preflightRes = await request(app)
      .options("/transfers")
      .set("Origin", "http://localhost:5173");
    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    expect(preflightRes.headers["access-control-allow-headers"]).toContain("Idempotency-Key");

    const disallowedRes = await request(app)
      .get("/health")
      .set("Origin", "https://evil.example.com");
    expect(disallowedRes.status).toBe(200);
    expect(disallowedRes.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
