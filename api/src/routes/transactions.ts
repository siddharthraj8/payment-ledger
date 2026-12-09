import { Router, type RequestHandler } from "express";
import type { Sql } from "postgres";
import { parseInput } from "../lib/validation.js";
import { getAuthContext, requireAuth } from "../middleware/auth.js";
import { withIdempotency } from "../middleware/idempotency.js";
import { accountParamsSchema } from "../services/accountService.js";
import { historyQuerySchema, listAccountTransactions } from "../services/historyService.js";
import {
  reverseBodySchema,
  reverseParamsSchema,
  reverseTransaction
} from "../services/reversalService.js";

const passthrough: RequestHandler = (_req, _res, next) => {
  next();
};

export function createTransactionsRouter(db: Sql, writeRateLimiter: RequestHandler = passthrough) {
  const router = Router();

  router.post(
    "/transactions/:id/reverse",
    requireAuth,
    writeRateLimiter,
    withIdempotency(db, async (req) => {
      const auth = getAuthContext(req);
      const params = parseInput(reverseParamsSchema, req.params);
      const rawBody: unknown = (req as { body?: unknown }).body ?? {};
      const body = parseInput(reverseBodySchema, rawBody);
      const result = await reverseTransaction(db, auth.userId, params.id, body.description);
      return { statusCode: 201, body: result };
    })
  );

  router.get("/accounts/:id/transactions", requireAuth, async (req, res) => {
    const auth = getAuthContext(req);
    const params = parseInput(accountParamsSchema, req.params);
    const query = parseInput(historyQuerySchema, req.query);
    const result = await listAccountTransactions(db, auth.userId, params.id, query);
    res.status(200).json(result);
  });

  return router;
}
