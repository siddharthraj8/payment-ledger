import postgres from "postgres";
import { env } from "../config/env.js";

export function createDbClient(databaseUrl: string) {
  return postgres(databaseUrl);
}

export const sql = createDbClient(env.DATABASE_URL);
