import postgres from "postgres";
import { env } from "../config/env.js";

export function createDbClient(databaseUrl: string, options?: postgres.Options<Record<string, never>>) {
  return postgres(databaseUrl, options);
}

export const sql = createDbClient(env.DATABASE_URL);
