import { Router } from "express";
import type { Sql } from "postgres";
import { parseInput } from "../lib/validation.js";
import { getAuthContext, requireAuth } from "../middleware/auth.js";
import {
  depositToWallet,
  walletTxSchema,
  withdrawFromWallet
} from "../services/walletTxService.js";

export function createWalletTransactionsRouter(db: Sql) {
  const router = Router();

  router.post("/deposits", requireAuth, async (req, res) => {
    const auth = getAuthContext(req);
    const input = parseInput(walletTxSchema, req.body);
    const result = await depositToWallet(db, auth.userId, input);
    res.status(201).json(result);
  });

  router.post("/withdrawals", requireAuth, async (req, res) => {
    const auth = getAuthContext(req);
    const input = parseInput(walletTxSchema, req.body);
    const result = await withdrawFromWallet(db, auth.userId, input);
    res.status(201).json(result);
  });

  return router;
}
