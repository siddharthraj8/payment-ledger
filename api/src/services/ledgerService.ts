import type { TransactionSql } from "postgres";
import { AppError } from "../lib/errors.js";

export type TransactionType = "deposit" | "withdrawal" | "transfer" | "reversal";

export interface LedgerEntryInput {
  accountId: string;
  amountMinor: bigint;
}

export interface TransactionMetadata {
  type: TransactionType;
  createdBy: string;
  description?: string | undefined;
  reversesId?: string | undefined;
}

export interface LockedAccountRow {
  id: string;
  user_id: string | null;
  kind: "wallet" | "system";
  currency: string;
  balance_minor: string;
}

export interface PostedEntryDto {
  id: string;
  transactionId: string;
  accountId: string;
  amountMinor: string;
  createdAt: string;
}

export interface PostedTransactionDto {
  id: string;
  type: TransactionType;
  description: string | null;
  reversesId: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface PostEntriesResult {
  transaction: PostedTransactionDto;
  entries: PostedEntryDto[];
  updatedBalances: Map<string, string>;
}

interface TransactionRow {
  id: string;
  type: TransactionType;
  description: string | null;
  reverses_id: string | null;
  created_by: string | null;
  created_at: Date;
}

interface EntryRow {
  id: string;
  transaction_id: string;
  account_id: string;
  amount_minor: string;
  created_at: Date;
}

export async function lockAccountsForUpdate(
  tx: TransactionSql,
  accountIds: readonly string[]
): Promise<LockedAccountRow[]> {
  const uniqueIds = [...new Set(accountIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (uniqueIds.length === 0) {
    return [];
  }
  return tx<LockedAccountRow[]>`
    SELECT id, user_id, kind, currency, balance_minor
    FROM accounts
    WHERE id = ANY(${uniqueIds}::uuid[])
    ORDER BY id ASC
    FOR UPDATE
  `;
}

export async function postEntries(
  tx: TransactionSql,
  entries: readonly LedgerEntryInput[],
  metadata: TransactionMetadata
): Promise<PostEntriesResult> {
  if (entries.length < 2) {
    throw new AppError(400, "INVALID_LEDGER_ENTRIES", "Transaction must contain at least two entries");
  }

  let total = 0n;
  const accountDeltas = new Map<string, bigint>();

  for (const entry of entries) {
    if (entry.amountMinor === 0n) {
      throw new AppError(400, "INVALID_LEDGER_ENTRIES", "Entry amount must be non-zero");
    }
    total += entry.amountMinor;
    accountDeltas.set(
      entry.accountId,
      (accountDeltas.get(entry.accountId) ?? 0n) + entry.amountMinor
    );
  }

  if (total !== 0n) {
    throw new AppError(422, "UNBALANCED_TRANSACTION", "Transaction entries must sum to zero");
  }

  const [createdTx] = await tx<TransactionRow[]>`
    INSERT INTO transactions (type, description, reverses_id, created_by)
    VALUES (
      ${metadata.type},
      ${metadata.description ?? null},
      ${metadata.reversesId ?? null},
      ${metadata.createdBy}
    )
    RETURNING id, type, description, reverses_id, created_by, created_at
  `;

  if (!createdTx) {
    throw new AppError(500, "INTERNAL_ERROR", "Failed to create transaction");
  }

  const entryValues = entries.map((entry) => ({
    transaction_id: createdTx.id,
    account_id: entry.accountId,
    amount_minor: entry.amountMinor.toString()
  }));

  const insertedEntries = await tx<EntryRow[]>`
    INSERT INTO entries ${tx(entryValues, "transaction_id", "account_id", "amount_minor")}
    RETURNING id, transaction_id, account_id, amount_minor, created_at
  `;

  const sortedAccountIds = [...accountDeltas.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const updatedBalances = new Map<string, string>();

  for (const accountId of sortedAccountIds) {
    const delta = accountDeltas.get(accountId);
    if (delta === undefined || delta === 0n) {
      continue;
    }
    const [updatedAccount] = await tx<{ id: string; balance_minor: string }[]>`
      UPDATE accounts
      SET balance_minor = balance_minor + ${delta.toString()}::bigint
      WHERE id = ${accountId}
      RETURNING id, balance_minor
    `;
    if (!updatedAccount) {
      throw new AppError(404, "ACCOUNT_NOT_FOUND", "Account not found");
    }
    updatedBalances.set(updatedAccount.id, updatedAccount.balance_minor);
  }

  return {
    transaction: {
      id: createdTx.id,
      type: createdTx.type,
      description: createdTx.description,
      reversesId: createdTx.reverses_id,
      createdBy: createdTx.created_by,
      createdAt: createdTx.created_at.toISOString()
    },
    entries: insertedEntries.map((entry) => ({
      id: entry.id,
      transactionId: entry.transaction_id,
      accountId: entry.account_id,
      amountMinor: entry.amount_minor,
      createdAt: entry.created_at.toISOString()
    })),
    updatedBalances
  };
}
