import type { Server } from "node:http";
import type { Sql } from "postgres";

export interface GracefulShutdownOptions {
  server: Server;
  db: Sql;
  timeoutMs?: number;
  onExit?: (code: number) => void;
}

export function setupGracefulShutdown(options: GracefulShutdownOptions) {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const onExit = options.onExit ?? ((code: number) => process.exit(code));
  let shutdownPromise: Promise<void> | null = null;

  return (signal: string): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      console.log(JSON.stringify({ level: "info", event: "shutdown_started", signal }));

      const forceTimer = setTimeout(() => {
        console.error(JSON.stringify({ level: "error", event: "shutdown_timeout" }));
        onExit(1);
      }, timeoutMs);
      forceTimer.unref();

      try {
        await new Promise<void>((resolve, reject) => {
          options.server.close((error) => {
            if (error) {
              reject(error);
              return;
            }
            resolve();
          });
          options.server.closeIdleConnections();
        });
        await options.db.end({ timeout: 5 });
        clearTimeout(forceTimer);
        console.log(JSON.stringify({ level: "info", event: "shutdown_complete" }));
        onExit(0);
      } catch {
        clearTimeout(forceTimer);
        console.error(JSON.stringify({ level: "error", event: "shutdown_failed" }));
        onExit(1);
      }
    })();

    return shutdownPromise;
  };
}
