import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseEnv } from "../src/config/env.js";

describe("health", () => {
  it("returns 200 ok", async () => {
    const app = createApp();
    const response = await request(app).get("/health");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "ok" });
  });

  it("throws a clear error when DATABASE_URL is missing", () => {
    expect(() => parseEnv({})).toThrow(/Invalid environment configuration:.*DATABASE_URL/);
  });

  it("throws a clear error when DATABASE_URL is empty", () => {
    expect(() => parseEnv({ DATABASE_URL: "" })).toThrow(/Invalid environment configuration:.*DATABASE_URL/);
  });
});
