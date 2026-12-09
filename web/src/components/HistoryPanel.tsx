import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  apiClient,
  type AccountDto,
  type HistoryItemDto,
  type TransactionType
} from "../api/client.ts";
import {
  isRetryableAttemptError,
  resolveAttemptKey,
  type PendingAttempt
} from "../lib/idempotencyAttempt.ts";
import { formatSignedMinorAmount } from "../lib/money.ts";

interface HistoryPanelProps {
  token: string;
  account: AccountDto | null;
  refreshTrigger: number;
  onReversed: () => Promise<void>;
  onUnauthorized: () => void;
}

export function HistoryPanel({
  token,
  account,
  refreshTrigger,
  onReversed,
  onUnauthorized
}: HistoryPanelProps) {
  const [items, setItems] = useState<HistoryItemDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<"" | TransactionType>("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [reversingTxId, setReversingTxId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const reverseAttemptRef = useRef<PendingAttempt | null>(null);

  const loadHistory = useCallback(
    async (cursorValue: string | undefined, append: boolean, isCancelled: () => boolean) => {
      if (!account) {
        if (!isCancelled()) {
          setItems([]);
          setNextCursor(null);
        }
        return;
      }

      if (!isCancelled()) {
        if (append) {
          setIsLoadingMore(true);
        } else {
          setIsLoading(true);
        }
        setErrorMessage(null);
      }

      try {
        const result = await apiClient.listAccountTransactions(token, account.id, {
          cursor: cursorValue,
          limit: 10,
          type: typeFilter || undefined,
          from: fromDate ? `${fromDate}T00:00:00.000Z` : undefined,
          to: toDate ? `${toDate}T23:59:59.999Z` : undefined
        });
        if (isCancelled()) {
          return;
        }
        setItems((prev) => (append ? [...prev, ...result.items] : result.items));
        setNextCursor(result.nextCursor);
      } catch (error: unknown) {
        if (isCancelled()) {
          return;
        }
        if (error instanceof ApiError) {
          if (error.status === 401) {
            onUnauthorized();
            return;
          }
          setErrorMessage(error.message);
        } else {
          setErrorMessage("Network error while loading transaction history.");
        }
      } finally {
        if (!isCancelled()) {
          setIsLoading(false);
          setIsLoadingMore(false);
        }
      }
    },
    [account, fromDate, onUnauthorized, toDate, token, typeFilter]
  );

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        void loadHistory(undefined, false, () => cancelled);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loadHistory, refreshTrigger]);

  async function handleReverse(transactionId: string) {
    if (reversingTxId) {
      return;
    }
    setErrorMessage(null);
    setReversingTxId(transactionId);

    const attempt = resolveAttemptKey(reverseAttemptRef.current, `reverse:${transactionId}`);
    reverseAttemptRef.current = attempt;

    try {
      await apiClient.reverseTransaction(token, attempt.key, transactionId);
      reverseAttemptRef.current = null;
      await onReversed();
    } catch (error: unknown) {
      if (error instanceof ApiError && error.status === 401) {
        reverseAttemptRef.current = null;
        onUnauthorized();
        return;
      }
      if (!isRetryableAttemptError(error)) {
        reverseAttemptRef.current = null;
      }
      setErrorMessage(
        error instanceof ApiError
          ? error.message
          : "Network error — clicking Reverse again will retry with the same Idempotency-Key."
      );
    } finally {
      setReversingTxId(null);
    }
  }

  const reversedTargetIds = new Set(
    items.map((item) => item.reversesId).filter((id): id is string => id !== null)
  );

  return (
    <section className="card history-card">
      <div className="section-header">
        <div>
          <h2>Transaction History</h2>
          {account && (
            <p className="muted">
              {account.name} ({account.currency})
            </p>
          )}
        </div>
        {account && (
          <button
            type="button"
            className="btn secondary"
            disabled={isLoading}
            onClick={() => {
              void loadHistory(undefined, false, () => false);
            }}
          >
            Refresh
          </button>
        )}
      </div>

      {!account ? (
        <p className="muted">Select an account to view its ledger entries.</p>
      ) : (
        <>
          <div className="filters-row">
            <label className="field">
              <span>Type</span>
              <select
                value={typeFilter}
                onChange={(event) => {
                  setTypeFilter(event.target.value as "" | TransactionType);
                }}
              >
                <option value="">All types</option>
                <option value="deposit">Deposit</option>
                <option value="withdrawal">Withdrawal</option>
                <option value="transfer">Transfer</option>
                <option value="reversal">Reversal</option>
              </select>
            </label>

            <label className="field">
              <span>From</span>
              <input
                type="date"
                value={fromDate}
                onChange={(event) => {
                  setFromDate(event.target.value);
                }}
              />
            </label>

            <label className="field">
              <span>To</span>
              <input
                type="date"
                value={toDate}
                onChange={(event) => {
                  setToDate(event.target.value);
                }}
              />
            </label>

            <button
              type="button"
              className="btn secondary filter-reset"
              onClick={() => {
                setTypeFilter("");
                setFromDate("");
                setToDate("");
              }}
            >
              Reset
            </button>
          </div>

          {errorMessage && (
            <div className="alert error" role="alert">
              {errorMessage}
            </div>
          )}

          {isLoading ? (
            <p className="muted">Loading history...</p>
          ) : items.length === 0 ? (
            <p className="muted">No matching transactions found.</p>
          ) : (
            <div className="history-list">
              {items.map((item) => {
                const isCredit = BigInt(item.amountMinor) > 0n;
                const canReverse =
                  item.type !== "reversal" && !reversedTargetIds.has(item.transactionId);
                return (
                  <div key={item.entryId} className="history-item">
                    <div className="history-main">
                      <div className="history-top">
                        <span className={`badge type-${item.type}`}>{item.type}</span>
                        <strong className={isCredit ? "amount credit" : "amount debit"}>
                          {formatSignedMinorAmount(item.amountMinor, account.currency)}
                        </strong>
                      </div>
                      <div className="history-desc">
                        {item.description ?? "No description"}
                      </div>
                      <div className="history-meta">
                        <span>{new Date(item.createdAt).toLocaleString()}</span>
                        <code className="mono-id">{item.transactionId}</code>
                      </div>
                    </div>
                    {canReverse && (
                      <button
                        type="button"
                        className="btn secondary"
                        disabled={reversingTxId !== null}
                        onClick={() => {
                          void handleReverse(item.transactionId);
                        }}
                      >
                        {reversingTxId === item.transactionId ? "Reversing..." : "Reverse"}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {nextCursor && (
            <div className="load-more-row">
              <button
                type="button"
                className="btn secondary"
                disabled={isLoadingMore}
                onClick={() => {
                  void loadHistory(nextCursor, true, () => false);
                }}
              >
                {isLoadingMore ? "Loading..." : "Load More"}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
