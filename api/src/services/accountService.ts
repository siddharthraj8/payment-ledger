import type { ISql } from "postgres";
import { z } from "zod";
import { SUPPORTED_CURRENCIES } from "../config/currencies.js";
import { AppError } from "../lib/errors.js";

export const createAccountSchema = z.object({
  name: z.string().trim().min(1).max(100),
  currency: z.enum(SUPPORTED_CURRENCIES)
});

export const accountParamsSchema = z.object({
  id: z.uuid()
});

export type CreateAccountInput = z.infer<typeof createAccountSchema>;

export interface AccountDto {
  id: string;
  userId: string | null;
  name: string;
  kind: "wallet" | "system";
  currency: string;
  balanceMinor: string;
  createdAt: string;
}

interface AccountRow {
  id: string;
  user_id: string | null;
  name: string;
  kind: "wallet" | "system";
  currency: string;
  balance_minor: string;
  created_at: Date;
}

function toAccountDto(row: AccountRow): AccountDto {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    kind: row.kind,
    currency: row.currency,
    balanceMinor: row.balance_minor,
    createdAt: row.created_at.toISOString()
  };
}

export async function createWalletAccount(
  db: ISql,
  userId: string,
  input: CreateAccountInput
): Promise<AccountDto> {
  const [created] = await db<AccountRow[]>`
    INSERT INTO accounts (user_id, name, kind, currency)
    VALUES (${userId}, ${input.name}, 'wallet', ${input.currency})
    RETURNING id, user_id, name, kind, currency, balance_minor, created_at
  `;
  if (!created) {
    throw new AppError(500, "INTERNAL_ERROR", "Failed to create account");
  }
  return toAccountDto(created);
}

export async function listUserAccounts(db: ISql, userId: string): Promise<AccountDto[]> {
  const rows = await db<AccountRow[]>`
    SELECT id, user_id, name, kind, currency, balance_minor, created_at
    FROM accounts
    WHERE user_id = ${userId} AND kind = 'wallet'
    ORDER BY created_at ASC, id ASC
  `;
  return rows.map(toAccountDto);
}

export async function getUserAccount(
  db: ISql,
  userId: string,
  accountId: string
): Promise<AccountDto> {
  const [account] = await db<AccountRow[]>`
    SELECT id, user_id, name, kind, currency, balance_minor, created_at
    FROM accounts
    WHERE id = ${accountId} AND user_id = ${userId} AND kind = 'wallet'
  `;
  if (!account) {
    throw new AppError(404, "ACCOUNT_NOT_FOUND", "Account not found");
  }
  return toAccountDto(account);
}
