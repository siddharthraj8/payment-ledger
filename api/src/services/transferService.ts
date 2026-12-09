import type { Sql } from "postgres";
import { z } from "zod";
import { AppError } from "../lib/errors.js";
import { positiveMinorAmountSchema } from "../lib/money.js";
import {
  lockAccountsForUpdate,
  postEntries,
  type PostedEntryDto,
  type PostedTransactionDto
} from "./ledgerService.js";

export const transferSchema = z
  .object({
    fromAccountId: z.uuid(),
    toAccountId: z.uuid(),
    amountMinor: positiveMinorAmountSchema,
    description: z.string().trim().min(1).max(255).optional()
  })
  .refine((data) => data.fromAccountId !== data.toAccountId, {
    error: "Source and destination accounts must differ",
    path: ["toAccountId"]
  });

export type TransferInput = z.infer<typeof transferSchema>;

export interface TransferResult {
  transaction: PostedTransactionDto;
  entries: PostedEntryDto[];
  balanceMinor: string;
}

export async function transferBetweenWallets(
  db: Sql,
  userId: string,
  input: TransferInput
): Promise<TransferResult> {
  return db.begin(async (tx) => {
    const lockedRows = await lockAccountsForUpdate(tx, [
      input.fromAccountId,
      input.toAccountId
    ]);

    const fromAccount = lockedRows.find((row) => row.id === input.fromAccountId);
    const toAccount = lockedRows.find((row) => row.id === input.toAccountId);

    if (!fromAccount || fromAccount.user_id !== userId || fromAccount.kind !== "wallet") {
      throw new AppError(404, "ACCOUNT_NOT_FOUND", "Source account not found");
    }

    if (!toAccount || toAccount.kind !== "wallet") {
      throw new AppError(404, "ACCOUNT_NOT_FOUND", "Destination account not found");
    }

    if (fromAccount.currency !== toAccount.currency) {
      throw new AppError(
        422,
        "CURRENCY_MISMATCH",
        "Source and destination accounts must have the same currency"
      );
    }

    if (BigInt(fromAccount.balance_minor) < input.amountMinor) {
      throw new AppError(422, "INSUFFICIENT_FUNDS", "Insufficient funds");
    }

    const posted = await postEntries(
      tx,
      [
        { accountId: fromAccount.id, amountMinor: -input.amountMinor },
        { accountId: toAccount.id, amountMinor: input.amountMinor }
      ],
      {
        type: "transfer",
        createdBy: userId,
        description: input.description
      }
    );

    const balanceMinor = posted.updatedBalances.get(fromAccount.id) ?? fromAccount.balance_minor;

    return {
      transaction: posted.transaction,
      entries: posted.entries,
      balanceMinor
    };
  });
}
