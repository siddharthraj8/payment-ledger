import express from "express";
import type { Sql } from "postgres";
import { env, type Env } from "./config/env.js";
import { sql as defaultSql } from "./db/client.js";
import { createCorsMiddleware } from "./middleware/cors.js";
import { createErrorHandler, notFoundHandler } from "./middleware/errorHandler.js";
import { createRateLimiter } from "./middleware/rateLimit.js";
import { requestIdMiddleware } from "./middleware/requestId.js";
import { requestLoggerMiddleware } from "./middleware/requestLogger.js";
import { createAccountsRouter } from "./routes/accounts.js";
import { createAdminRouter } from "./routes/admin.js";
import { createAuthRouter } from "./routes/auth.js";
import { healthRouter } from "./routes/health.js";
import { createTransactionsRouter } from "./routes/transactions.js";
import { createTransfersRouter } from "./routes/transfers.js";
import { createWalletTransactionsRouter } from "./routes/walletTransactions.js";

export interface AppOptions {
  db?: Sql;
  nodeEnv?: Env["NODE_ENV"];
  corsOrigin?: string;
  rateLimit?: {
    windowMs?: number;
    maxRequests?: number;
  };
  configureTestRoutes?: (app: express.Express) => void;
}

export function createApp(options: AppOptions = {}) {
  const db = options.db ?? defaultSql;
  const nodeEnv = options.nodeEnv ?? env.NODE_ENV;
  const corsOrigin = options.corsOrigin ?? env.CORS_ORIGIN;
  const windowMs = options.rateLimit?.windowMs ?? env.RATE_LIMIT_WINDOW_MS;
  const maxRequests = options.rateLimit?.maxRequests ?? env.RATE_LIMIT_MAX_WRITE;

  const authWriteLimiter = createRateLimiter({
    windowMs,
    maxRequests,
    keyGenerator: (req) => `ip:${req.ip ?? "unknown"}`
  });

  const userWriteLimiter = createRateLimiter({
    windowMs,
    maxRequests,
    keyGenerator: (req) => `user:${req.auth?.userId ?? req.ip ?? "unknown"}`
  });

  const app = express();
  app.disable("x-powered-by");
  app.use(requestIdMiddleware);
  app.use(createCorsMiddleware(corsOrigin));
  app.use(requestLoggerMiddleware);
  app.use(express.json({ limit: "64kb" }));
  app.use(healthRouter);
  app.use(createAuthRouter(db, authWriteLimiter));
  app.use(createAccountsRouter(db, userWriteLimiter));
  app.use(createWalletTransactionsRouter(db, userWriteLimiter));
  app.use(createTransfersRouter(db, userWriteLimiter));
  app.use(createTransactionsRouter(db, userWriteLimiter));
  app.use(createAdminRouter(db));
  if (options.configureTestRoutes) {
    options.configureTestRoutes(app);
  }
  app.use(notFoundHandler);
  app.use(createErrorHandler(nodeEnv));
  return app;
}
