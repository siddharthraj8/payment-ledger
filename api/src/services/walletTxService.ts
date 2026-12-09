import type { Sql } from "postgres";
import { z } from "zod";
import { AppError } from "../lib/errors.js";
import { positiveMinorAmountSchema } from "../lib/money.js";
import { postEntries, type PostedEntryDto, type PostedTransactionDto } from "./ledgerService.js";

export const walletTxSchema = z.object({
  accountId: z.uuid(),
  amountMinor: positiveMinorAmountSchema,
  description: z.string().trim().min(1).max(255).optional()
});

export type WalletTxInput = z.infer<typeof walletTxSchema>;

export interface WalletTxResult {
  transaction: PostedTransactionDto;
  entries: PostedEntryDto[];
  balanceMinor: string;
}

interface LockedAccountRow {
  id: string;
  user_id: string | null;
  kind: "wallet" | "system";
  currency: string;
  balance_minor: string;
}

async function executeWalletCounterpartyTx(
  db: Sql,
  userId: string,
  input: WalletTxInput,
  direction: "deposit" | "withdrawal"
): Promise<WalletTxResult> {
  return db.begin(async (tx) => {
    const [walletLookup] = await tx<{ id: string; currency: string }[]>`
      SELECT id, currency
      FROM accounts
      WHERE id = ${input.accountId} AND user_id = ${userId} AND kind = 'wallet'
    `;
    if (!walletLookup) {
      throw new AppError(404, "ACCOUNT_NOT_FOUND", "Account not found");
    }

    const [systemLookup] = await tx<{ id: string }[]>`
      SELECT id
      FROM accounts
      WHERE kind = 'system' AND currency = ${walletLookup.currency}
    `;
    if (!systemLookup) {
      throw new AppError(
        500,
        "INTERNAL_ERROR",
        `Missing system account for currency ${walletLookup.currency}`
      );
    }

    const [firstId, secondId] =
      walletLookup.id < systemLookup.id
        ? [walletLookup.id, systemLookup.id]
        : [systemLookup.id, walletLookup.id];

    const lockedRows = await tx<LockedAccountRow[]>`
      SELECT id, user_id, kind, currency, balance_minor
      FROM accounts
      WHERE id IN (${firstId}, ${secondId})
      ORDER BY id ASC
      FOR UPDATE
    `;

    const lockedWallet = lockedRows.find((row) => row.id === walletLookup.id);
    const lockedSystem = lockedRows.find((row) => row.id === systemLookup.id);
    if (
      !lockedWallet ||
      !lockedSystem ||
      lockedWallet.user_id !== userId ||
      lockedWallet.kind !== "wallet"
    ) {
      throw new AppError(404, "ACCOUNT_NOT_FOUND", "Account not found");
    }

    if (direction === "withdrawal" && BigInt(lockedWallet.balance_minor) < input.amountMinor) {
      throw new AppError(422, "INSUFFICIENT_FUNDS", "Insufficient funds");
    }

    const walletDelta = direction === "deposit" ? input.amountMinor : -input.amountMinor;
    const systemDelta = -walletDelta;

    const posted = await postEntries(
      tx,
      [
        { accountId: lockedSystem.id, amountMinor: systemDelta },
        { accountId: lockedWallet.id, amountMinor: walletDelta }
      ],
      {
        type: direction,
        createdBy: userId,
        description: input.description
      }
    );

    const balanceMinor = posted.updatedBalances.get(lockedWallet.id) ?? lockedWallet.balance_minor;

    return {
      transaction: posted.transaction,
      entries: posted.entries,
      balanceMinor
    };
  });
}

export async function depositToWallet(
  db: Sql,
  userId: string,
  input: WalletTxInput
): Promise<WalletTxResult> {
  return executeWalletCounterpartyTx(db, userId, input, "deposit");
}

export async function withdrawFromWallet(
  db: Sql,
  userId: string,
  input: WalletTxInput
): Promise<WalletTxResult> {
  return executeWalletCounterpartyTx(db, userId, input, "withdrawal");
}
