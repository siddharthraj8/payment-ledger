import { Router } from "express";
import type { Sql } from "postgres";
import { parseInput } from "../lib/validation.js";
import { getAuthContext, requireAuth } from "../middleware/auth.js";
import { transferBetweenWallets, transferSchema } from "../services/transferService.js";

export function createTransfersRouter(db: Sql) {
  const router = Router();

  router.post("/transfers", requireAuth, async (req, res) => {
    const auth = getAuthContext(req);
    const input = parseInput(transferSchema, req.body);
    const result = await transferBetweenWallets(db, auth.userId, input);
    res.status(201).json(result);
  });

  return router;
}
