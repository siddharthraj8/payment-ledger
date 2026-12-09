import { Router, type RequestHandler } from "express";
import type { Sql } from "postgres";
import { parseInput } from "../lib/validation.js";
import { getAuthContext, requireAuth } from "../middleware/auth.js";
import { withIdempotency } from "../middleware/idempotency.js";
import {
  depositToWallet,
  walletTxSchema,
  withdrawFromWallet
} from "../services/walletTxService.js";

const passthrough: RequestHandler = (_req, _res, next) => {
  next();
};

export function createWalletTransactionsRouter(
  db: Sql,
  writeRateLimiter: RequestHandler = passthrough
) {
  const router = Router();

  router.post(
    "/deposits",
    requireAuth,
    writeRateLimiter,
    withIdempotency(db, async (req) => {
      const auth = getAuthContext(req);
      const input = parseInput(walletTxSchema, req.body);
      const result = await depositToWallet(db, auth.userId, input);
      return { statusCode: 201, body: result };
    })
  );

  router.post(
    "/withdrawals",
    requireAuth,
    writeRateLimiter,
    withIdempotency(db, async (req) => {
      const auth = getAuthContext(req);
      const input = parseInput(walletTxSchema, req.body);
      const result = await withdrawFromWallet(db, auth.userId, input);
      return { statusCode: 201, body: result };
    })
  );

  return router;
}
