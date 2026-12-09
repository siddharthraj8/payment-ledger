import type { Sql } from "postgres";

export interface ReconcileCheckResult {
  ok: boolean;
  offendingIds: string[];
}

export interface ReconcileReport {
  ok: boolean;
  checks: {
    accountBalancesMatchEntries: ReconcileCheckResult;
    transactionsSumToZero: ReconcileCheckResult;
    currencyBalancesSumToZero: ReconcileCheckResult;
  };
}

export async function runReconciliation(db: Sql): Promise<ReconcileReport> {
  return db.begin("ISOLATION LEVEL REPEATABLE READ READ ONLY", async (tx) => {
    const mismatchedAccounts = await tx<{ id: string }[]>`
      WITH entry_totals AS (
        SELECT account_id, COALESCE(SUM(amount_minor), 0) AS sum_minor
        FROM entries
        GROUP BY account_id
      )
      SELECT a.id
      FROM accounts a
      LEFT JOIN entry_totals et ON et.account_id = a.id
      WHERE a.balance_minor <> COALESCE(et.sum_minor, 0)
      ORDER BY a.id ASC
    `;

    const unbalancedTransactions = await tx<{ id: string }[]>`
      SELECT t.id
      FROM transactions t
      LEFT JOIN entries e ON e.transaction_id = t.id
      GROUP BY t.id
      HAVING COUNT(e.id) = 0 OR COALESCE(SUM(e.amount_minor), 0) <> 0
      ORDER BY t.id ASC
    `;

    const unbalancedCurrencies = await tx<{ currency: string }[]>`
      SELECT currency
      FROM accounts
      GROUP BY currency
      HAVING SUM(balance_minor) <> 0
      ORDER BY currency ASC
    `;

    const accountCheck: ReconcileCheckResult = {
      ok: mismatchedAccounts.length === 0,
      offendingIds: mismatchedAccounts.map((row) => row.id)
    };

    const transactionCheck: ReconcileCheckResult = {
      ok: unbalancedTransactions.length === 0,
      offendingIds: unbalancedTransactions.map((row) => row.id)
    };

    const currencyCheck: ReconcileCheckResult = {
      ok: unbalancedCurrencies.length === 0,
      offendingIds: unbalancedCurrencies.map((row) => row.currency)
    };

    return {
      ok: accountCheck.ok && transactionCheck.ok && currencyCheck.ok,
      checks: {
        accountBalancesMatchEntries: accountCheck,
        transactionsSumToZero: transactionCheck,
        currencyBalancesSumToZero: currencyCheck
      }
    };
  });
}
