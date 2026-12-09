import type { ISql } from "postgres";
import { z } from "zod";
import { AppError } from "../lib/errors.js";
import type { TransactionType } from "./ledgerService.js";

const isoDateStringSchema = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    error: "Must be a valid ISO date or timestamp"
  });

export const historyQuerySchema = z
  .object({
    cursor: z.string().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    type: z.enum(["deposit", "withdrawal", "transfer", "reversal"]).optional(),
    from: isoDateStringSchema.optional(),
    to: isoDateStringSchema.optional()
  })
  .refine(
    (data) => {
      if (data.from && data.to) {
        return Date.parse(data.from) <= Date.parse(data.to);
      }
      return true;
    },
    {
      error: "`from` must be earlier than or equal to `to`",
      path: ["from"]
    }
  );

export type HistoryQueryInput = z.infer<typeof historyQuerySchema>;

const cursorPayloadSchema = z.object({
  createdAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/),
  id: z.string().regex(/^[1-9]\d*$/)
});

type CursorPayload = z.infer<typeof cursorPayloadSchema>;

export interface AccountTransactionItemDto {
  entryId: string;
  transactionId: string;
  type: TransactionType;
  amountMinor: string;
  description: string | null;
  reversesId: string | null;
  createdAt: string;
}

export interface AccountHistoryResult {
  items: AccountTransactionItemDto[];
  nextCursor: string | null;
}

interface HistoryEntryRow {
  entry_id: string;
  transaction_id: string;
  type: TransactionType;
  amount_minor: string;
  description: string | null;
  reverses_id: string | null;
  created_at: Date;
  cursor_ts: string;
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(rawCursor: string): CursorPayload {
  try {
    const decodedJson: unknown = JSON.parse(
      Buffer.from(rawCursor, "base64url").toString("utf8")
    );
    const parsed = cursorPayloadSchema.safeParse(decodedJson);
    if (!parsed.success) {
      throw new AppError(400, "INVALID_CURSOR", "Invalid pagination cursor");
    }
    return parsed.data;
  } catch (error: unknown) {
    if (error instanceof AppError) {
      throw error;
    }
    throw new AppError(400, "INVALID_CURSOR", "Invalid pagination cursor");
  }
}

export async function listAccountTransactions(
  db: ISql,
  userId: string,
  accountId: string,
  query: HistoryQueryInput
): Promise<AccountHistoryResult> {
  const [account] = await db<{ id: string }[]>`
    SELECT id
    FROM accounts
    WHERE id = ${accountId} AND user_id = ${userId} AND kind = 'wallet'
  `;
  if (!account) {
    throw new AppError(404, "ACCOUNT_NOT_FOUND", "Account not found");
  }

  const decodedCursor = query.cursor ? decodeCursor(query.cursor) : null;
  const fetchLimit = query.limit + 1;

  const typeFilter = query.type ? db`AND t.type = ${query.type}` : db``;
  const fromFilter = query.from ? db`AND e.created_at >= ${query.from}::timestamptz` : db``;
  const toFilter = query.to ? db`AND e.created_at <= ${query.to}::timestamptz` : db``;
  const cursorFilter = decodedCursor
    ? db`AND (e.created_at, e.id) < (${decodedCursor.createdAt}::timestamptz, ${decodedCursor.id}::bigint)`
    : db``;

  const rows = await db<HistoryEntryRow[]>`
    SELECT
      e.id AS entry_id,
      e.transaction_id,
      t.type,
      e.amount_minor,
      t.description,
      t.reverses_id,
      e.created_at,
      to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
    FROM entries e
    INNER JOIN transactions t ON t.id = e.transaction_id
    WHERE e.account_id = ${accountId}
      ${typeFilter}
      ${fromFilter}
      ${toFilter}
      ${cursorFilter}
    ORDER BY e.created_at DESC, e.id DESC
    LIMIT ${fetchLimit}
  `;

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const lastRow = pageRows[pageRows.length - 1];

  return {
    items: pageRows.map((row) => ({
      entryId: row.entry_id,
      transactionId: row.transaction_id,
      type: row.type,
      amountMinor: row.amount_minor,
      description: row.description,
      reversesId: row.reverses_id,
      createdAt: row.created_at.toISOString()
    })),
    nextCursor: hasMore && lastRow ? encodeCursor({ createdAt: lastRow.cursor_ts, id: lastRow.entry_id }) : null
  };
}
