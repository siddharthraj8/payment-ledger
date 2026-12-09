import { Router, type RequestHandler } from "express";
import type { ISql } from "postgres";
import { parseInput } from "../lib/validation.js";
import { loginSchema, loginUser, registerSchema, registerUser } from "../services/authService.js";

const passthrough: RequestHandler = (_req, _res, next) => {
  next();
};

export function createAuthRouter(db: ISql, writeRateLimiter: RequestHandler = passthrough) {
  const router = Router();

  router.post("/auth/register", writeRateLimiter, async (req, res) => {
    const input = parseInput(registerSchema, req.body);
    const result = await registerUser(db, input);
    res.status(201).json(result);
  });

  router.post("/auth/login", writeRateLimiter, async (req, res) => {
    const input = parseInput(loginSchema, req.body);
    const result = await loginUser(db, input);
    res.status(200).json(result);
  });

  return router;
}
