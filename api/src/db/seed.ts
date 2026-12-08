import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ISql } from "postgres";
import { SUPPORTED_CURRENCIES } from "../config/currencies.js";

export async function seedSystemAccounts(db: ISql): Promise<void> {
  for (const currency of SUPPORTED_CURRENCIES) {
    const accountName = `external-${currency}`;
    await db`
      INSERT INTO accounts (name, kind, currency, balance_minor)
      VALUES (${accountName}, 'system', ${currency}, 0)
      ON CONFLICT (currency) WHERE kind = 'system' DO NOTHING
    `;
  }
}

const entryArg = process.argv[1];
const isDirectExecution =
  entryArg !== undefined && pathToFileURL(path.resolve(entryArg)).href === import.meta.url;

if (isDirectExecution) {
  const { sql } = await import("./client.js");
  try {
    await seedSystemAccounts(sql);
    console.log(`Seeded system accounts for: ${SUPPORTED_CURRENCIES.join(", ")}`);
  } catch (error: unknown) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}
