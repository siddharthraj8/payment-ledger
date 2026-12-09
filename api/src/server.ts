import { env } from "./config/env.js";
import { createApp } from "./app.js";
import { sql } from "./db/client.js";
import { setupGracefulShutdown } from "./lib/shutdown.js";

const app = createApp({ db: sql, nodeEnv: env.NODE_ENV });

const server = app.listen(env.PORT, () => {
  console.log(JSON.stringify({ level: "info", event: "server_started", port: env.PORT }));
});

const shutdown = setupGracefulShutdown({ server, db: sql });

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
