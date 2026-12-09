import { Router } from "express";
import type { Sql } from "postgres";
import { parseInput } from "../lib/validation.js";
import { getAuthContext, requireAuth } from "../middleware/auth.js";
import { withIdempotency } from "../middleware/idempotency.js";
import { transferBetweenWallets, transferSchema } from "../services/transferService.js";

export function createTransfersRouter(db: Sql) {
  const router = Router();

  router.post(
    "/transfers",
    requireAuth,
    withIdempotency(db, async (req) => {
      const auth = getAuthContext(req);
      const input = parseInput(transferSchema, req.body);
      const result = await transferBetweenWallets(db, auth.userId, input);
      return { statusCode: 201, body: result };
    })
  );

  return router;
}
