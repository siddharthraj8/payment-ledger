import postgres, { type Sql } from "postgres";
import { z } from "zod";
import { AppError } from "../lib/errors.js";
import {
  lockAccountsForUpdate,
  postEntries,
  type PostedEntryDto,
  type PostedTransactionDto
} from "./ledgerService.js";

export const reverseParamsSchema = z.object({
  id: z.uuid()
});

export const reverseBodySchema = z.object({
  description: z.string().trim().min(1).max(255).optional()
});

export interface ReversalResult {
  transaction: PostedTransactionDto;
  entries: PostedEntryDto[];
}

interface OriginalTransactionRow {
  id: string;
  type: "deposit" | "withdrawal" | "transfer" | "reversal";
  description: string | null;
  created_by: string | null;
}

interface OriginalEntryRow {
  account_id: string;
  amount_minor: string;
}

export async function reverseTransaction(
  db: Sql,
  userId: string,
  transactionId: string,
  description?: string
): Promise<ReversalResult> {
  return db.begin(async (tx) => {
    const [originalTx] = await tx<OriginalTransactionRow[]>`
      SELECT id, type, description, created_by
      FROM transactions
      WHERE id = ${transactionId}
      FOR UPDATE
    `;

    if (!originalTx || originalTx.created_by !== userId) {
      throw new AppError(404, "TRANSACTION_NOT_FOUND", "Transaction not found");
    }

    if (originalTx.type === "reversal") {
      throw new AppError(422, "CANNOT_REVERSE_REVERSAL", "Cannot reverse a reversal transaction");
    }

    const [existingReversal] = await tx<{ id: string }[]>`
      SELECT id
      FROM transactions
      WHERE reverses_id = ${originalTx.id}
    `;
    if (existingReversal) {
      throw new AppError(422, "ALREADY_REVERSED", "Transaction has already been reversed");
    }

    const originalEntries = await tx<OriginalEntryRow[]>`
      SELECT account_id, amount_minor
      FROM entries
      WHERE transaction_id = ${originalTx.id}
      ORDER BY id ASC
    `;
    if (originalEntries.length < 2) {
      throw new AppError(500, "INTERNAL_ERROR", "Original transaction has invalid entries");
    }

    const reversedEntries = originalEntries.map((entry) => ({
      accountId: entry.account_id,
      amountMinor: -BigInt(entry.amount_minor)
    }));

    const netDeltaByAccount = new Map<string, bigint>();
    for (const entry of reversedEntries) {
      netDeltaByAccount.set(
        entry.accountId,
        (netDeltaByAccount.get(entry.accountId) ?? 0n) + entry.amountMinor
      );
    }

    const lockedAccounts = await lockAccountsForUpdate(tx, [...netDeltaByAccount.keys()]);
    const lockedById = new Map(lockedAccounts.map((account) => [account.id, account]));

    for (const [accountId, delta] of netDeltaByAccount.entries()) {
      const account = lockedById.get(accountId);
      if (!account) {
        throw new AppError(404, "ACCOUNT_NOT_FOUND", "Account not found");
      }
      if (account.kind === "wallet" && BigInt(account.balance_minor) + delta < 0n) {
        throw new AppError(
          422,
          "INSUFFICIENT_FUNDS",
          "Reversal would result in a negative wallet balance"
        );
      }
    }

    const reversalDescription =
      description ??
      (originalTx.description
        ? `Reversal: ${originalTx.description}`
        : `Reversal of ${originalTx.id}`);

    try {
      const posted = await postEntries(tx, reversedEntries, {
        type: "reversal",
        createdBy: userId,
        reversesId: originalTx.id,
        description: reversalDescription
      });

      return {
        transaction: posted.transaction,
        entries: posted.entries
      };
    } catch (error: unknown) {
      if (error instanceof postgres.PostgresError && error.code === "23505") {
        throw new AppError(422, "ALREADY_REVERSED", "Transaction has already been reversed");
      }
      throw error;
    }
  });
}
