import express from "express";
import type { ISql } from "postgres";
import { sql as defaultSql } from "./db/client.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { requestIdMiddleware } from "./middleware/requestId.js";
import { createAccountsRouter } from "./routes/accounts.js";
import { createAuthRouter } from "./routes/auth.js";
import { healthRouter } from "./routes/health.js";

export interface AppOptions {
  db?: ISql;
  configureTestRoutes?: (app: express.Express) => void;
}

export function createApp(options: AppOptions = {}) {
  const db = options.db ?? defaultSql;
  const app = express();
  app.use(requestIdMiddleware);
  app.use(express.json());
  app.use(healthRouter);
  app.use(createAuthRouter(db));
  app.use(createAccountsRouter(db));
  if (options.configureTestRoutes) {
    options.configureTestRoutes(app);
  }
  app.use(errorHandler);
  return app;
}
