import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { env, parseEnv } from "../src/config/env.js";
import { runMigrations } from "../src/db/migrate.js";
import { signAccessToken } from "../src/lib/jwt.js";
import { requireAuth } from "../src/middleware/auth.js";
import { createTestDb, truncateAllData } from "./helpers/db.js";

interface ErrorResponseBody {
  error: {
    code: string;
    message: string;
    requestId: string;
  };
}

interface AuthResponseBody {
  user: {
    id: string;
    email: string;
    role: string;
    createdAt: string;
  };
  token: string;
}

describe("authentication", () => {
  const db = createTestDb();
  const app = createApp({
    db,
    configureTestRoutes: (expressApp) => {
      expressApp.get("/protected", requireAuth, (req, res) => {
        res.status(200).json({ auth: req.auth });
      });
    }
  });

  beforeAll(async () => {
    await runMigrations(db);
  });

  beforeEach(async () => {
    await truncateAllData(db);
  });

  afterAll(async () => {
    await db.end();
  });

  it("registers a user with argon2id hash, returns token, and never leaks password or hash", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const secretPassword = "SuperSecretPassword123!";

    try {
      const response = await request(app).post("/auth/register").send({
        email: "  Alice@Example.com ",
        password: secretPassword
      });

      expect(response.status).toBe(201);
      const body = response.body as AuthResponseBody;
      expect(body.user.email).toBe("alice@example.com");
      expect(body.user.role).toBe("user");
      expect(typeof body.token).toBe("string");

      const serializedBody = JSON.stringify(response.body);
      expect(serializedBody).not.toContain(secretPassword);
      expect(serializedBody).not.toContain("password_hash");
      expect(serializedBody).not.toContain("$argon2");

      const [storedUser] = await db<{ password_hash: string }[]>`
        SELECT password_hash FROM users WHERE id = ${body.user.id}
      `;
      expect(storedUser?.password_hash).toMatch(/^\$argon2id\$/);

      const allLogs = JSON.stringify([...logSpy.mock.calls, ...errorSpy.mock.calls]);
      expect(allLogs).not.toContain(secretPassword);
      expect(allLogs).not.toContain("$argon2");
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("logs in an existing user and grants access to protected routes", async () => {
    const secretPassword = "StrongPassword987!";
    const registerRes = await request(app).post("/auth/register").send({
      email: "bob@example.com",
      password: secretPassword
    });
    expect(registerRes.status).toBe(201);
    const registered = registerRes.body as AuthResponseBody;

    const loginRes = await request(app).post("/auth/login").send({
      email: "BOB@example.com",
      password: secretPassword
    });
    expect(loginRes.status).toBe(200);
    const loggedIn = loginRes.body as AuthResponseBody;
    expect(loggedIn.user.id).toBe(registered.user.id);
    expect(JSON.stringify(loginRes.body)).not.toContain(secretPassword);
    expect(JSON.stringify(loginRes.body)).not.toContain("password_hash");

    const protectedRes = await request(app)
      .get("/protected")
      .set("Authorization", `Bearer ${loggedIn.token}`);
    expect(protectedRes.status).toBe(200);
    expect(protectedRes.body).toEqual({
      auth: {
        userId: registered.user.id,
        role: "user"
      }
    });
  });

  it("returns identical 401 errors for wrong password and non-existent user", async () => {
    await request(app).post("/auth/register").send({
      email: "carol@example.com",
      password: "CorrectPassword1!"
    });

    const wrongPasswordRes = await request(app).post("/auth/login").send({
      email: "carol@example.com",
      password: "WrongPassword1!"
    });
    const missingUserRes = await request(app).post("/auth/login").send({
      email: "nobody@example.com",
      password: "WrongPassword1!"
    });

    expect(wrongPasswordRes.status).toBe(401);
    expect(missingUserRes.status).toBe(401);

    const wrongBody = wrongPasswordRes.body as ErrorResponseBody;
    const missingBody = missingUserRes.body as ErrorResponseBody;
    expect(wrongBody.error.code).toBe("INVALID_CREDENTIALS");
    expect(wrongBody.error.code).toBe(missingBody.error.code);
    expect(wrongBody.error.message).toBe(missingBody.error.message);
    expect(typeof wrongBody.error.requestId).toBe("string");
  });

  it("rejects duplicate email registration regardless of casing", async () => {
    const first = await request(app).post("/auth/register").send({
      email: "dave@example.com",
      password: "Password123!"
    });
    expect(first.status).toBe(201);

    const duplicate = await request(app).post("/auth/register").send({
      email: "Dave@Example.com",
      password: "Password123!"
    });
    expect(duplicate.status).toBe(409);
    const body = duplicate.body as ErrorResponseBody;
    expect(body.error.code).toBe("EMAIL_ALREADY_EXISTS");
  });

  it("rejects missing, malformed, wrong-secret, and expired tokens with 401", async () => {
    const missingRes = await request(app).get("/protected");
    expect(missingRes.status).toBe(401);

    const basicHeaderRes = await request(app)
      .get("/protected")
      .set("Authorization", "Basic dXNlcjpwYXNz");
    expect(basicHeaderRes.status).toBe(401);

    const malformedRes = await request(app)
      .get("/protected")
      .set("Authorization", "Bearer not-a-valid-jwt");
    expect(malformedRes.status).toBe(401);

    const expiredToken = signAccessToken(
      { userId: randomUUID(), role: "user" },
      -10
    );
    const expiredRes = await request(app)
      .get("/protected")
      .set("Authorization", `Bearer ${expiredToken}`);
    expect(expiredRes.status).toBe(401);

    const wrongSecretToken = jwt.sign({ role: "user" }, "different-secret-key-with-at-least-32-chars", {
      subject: randomUUID(),
      expiresIn: "1h"
    });
    const wrongSecretRes = await request(app)
      .get("/protected")
      .set("Authorization", `Bearer ${wrongSecretToken}`);
    expect(wrongSecretRes.status).toBe(401);
  });

  it("rejects invalid registration input with 400 validation error", async () => {
    const response = await request(app).post("/auth/register").send({
      email: "not-an-email",
      password: "short"
    });
    expect(response.status).toBe(400);
    const body = response.body as ErrorResponseBody;
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(typeof body.error.requestId).toBe("string");
  });

  it("requires JWT_SECRET in env with no default", () => {
    expect(() =>
      parseEnv({
        DATABASE_URL: env.DATABASE_URL
      })
    ).toThrow(/JWT_SECRET/);

    expect(() =>
      parseEnv({
        DATABASE_URL: env.DATABASE_URL,
        JWT_SECRET: "too-short"
      })
    ).toThrow(/JWT_SECRET/);
  });
});
