import { Router, type RequestHandler } from "express";
import type { ISql } from "postgres";
import { parseInput } from "../lib/validation.js";
import { getAuthContext, requireAuth } from "../middleware/auth.js";
import {
  accountParamsSchema,
  createAccountSchema,
  createWalletAccount,
  getUserAccount,
  listUserAccounts
} from "../services/accountService.js";

const passthrough: RequestHandler = (_req, _res, next) => {
  next();
};

export function createAccountsRouter(db: ISql, writeRateLimiter: RequestHandler = passthrough) {
  const router = Router();

  router.post("/accounts", requireAuth, writeRateLimiter, async (req, res) => {
    const auth = getAuthContext(req);
    const input = parseInput(createAccountSchema, req.body);
    const account = await createWalletAccount(db, auth.userId, input);
    res.status(201).json({ account });
  });

  router.get("/accounts", requireAuth, async (req, res) => {
    const auth = getAuthContext(req);
    const accounts = await listUserAccounts(db, auth.userId);
    res.status(200).json({ accounts });
  });

  router.get("/accounts/:id", requireAuth, async (req, res) => {
    const auth = getAuthContext(req);
    const params = parseInput(accountParamsSchema, req.params);
    const account = await getUserAccount(db, auth.userId, params.id);
    res.status(200).json({ account });
  });

  return router;
}
