import { Router } from "express";
import type { Sql } from "postgres";
import { requireAdmin, requireAuth } from "../middleware/auth.js";
import { runReconciliation } from "../services/reconcileService.js";

export function createAdminRouter(db: Sql) {
  const router = Router();

  router.get("/admin/reconcile", requireAuth, requireAdmin, async (_req, res) => {
    const report = await runReconciliation(db);
    res.status(200).json(report);
  });

  return router;
}
