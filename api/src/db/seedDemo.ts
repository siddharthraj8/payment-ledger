import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Sql } from "postgres";
import { createWalletAccount } from "../services/accountService.js";
import { registerUser } from "../services/authService.js";
import { depositToWallet } from "../services/walletTxService.js";
import { seedSystemAccounts } from "./seed.js";

export const DEFAULT_DEMO_EMAIL = "demo@paymentledger.dev";
export const DEFAULT_DEMO_PASSWORD = "DemoPass123!";
export const DEMO_INITIAL_FUNDING_MINOR = 100000n;

export interface DemoSeedResult {
  userId: string;
  email: string;
  primaryAccountId: string;
  savingsAccountId: string;
}

export async function seedDemoData(
  db: Sql,
  options: { email?: string; password?: string } = {}
): Promise<DemoSeedResult> {
  await seedSystemAccounts(db);

  const email = (options.email ?? process.env.DEMO_USER_EMAIL ?? DEFAULT_DEMO_EMAIL)
    .trim()
    .toLowerCase();
  const password = options.password ?? process.env.DEMO_USER_PASSWORD ?? DEFAULT_DEMO_PASSWORD;

  const [existingUser] = await db<{ id: string }[]>`
    SELECT id FROM users WHERE email = ${email}
  `;

  const userId = existingUser
    ? existingUser.id
    : (await registerUser(db, { email, password })).user.id;

  const existingWallets = await db<{ id: string; name: string }[]>`
    SELECT id, name
    FROM accounts
    WHERE user_id = ${userId} AND kind = 'wallet'
  `;

  let primaryWallet = existingWallets.find((wallet) => wallet.name === "Primary Wallet");
  if (!primaryWallet) {
    const created = await createWalletAccount(db, userId, {
      name: "Primary Wallet",
      currency: "INR"
    });
    await depositToWallet(db, userId, {
      accountId: created.id,
      amountMinor: DEMO_INITIAL_FUNDING_MINOR,
      description: "Demo initial funding"
    });
    primaryWallet = { id: created.id, name: created.name };
  }

  let savingsWallet = existingWallets.find((wallet) => wallet.name === "Savings Wallet");
  if (!savingsWallet) {
    const created = await createWalletAccount(db, userId, {
      name: "Savings Wallet",
      currency: "INR"
    });
    savingsWallet = { id: created.id, name: created.name };
  }

  return {
    userId,
    email,
    primaryAccountId: primaryWallet.id,
    savingsAccountId: savingsWallet.id
  };
}

const entryArg = process.argv[1];
const isDirectExecution =
  entryArg !== undefined && pathToFileURL(path.resolve(entryArg)).href === import.meta.url;

if (isDirectExecution) {
  const { sql } = await import("./client.js");
  try {
    const result = await seedDemoData(sql);
    console.log(
      `Demo seed ready: ${result.email} (Primary: ${result.primaryAccountId}, Savings: ${result.savingsAccountId})`
    );
  } catch (error: unknown) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}
