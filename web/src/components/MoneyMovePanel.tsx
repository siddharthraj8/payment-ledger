import { useRef, useState, type SubmitEvent } from "react";
import { ApiError, apiClient, type AccountDto } from "../api/client.ts";
import {
  isRetryableAttemptError,
  resolveAttemptKey,
  type PendingAttempt
} from "../lib/idempotencyAttempt.ts";
import { parseMajorToMinorString } from "../lib/money.ts";

type MoveTab = "deposit" | "withdrawal" | "transfer";

interface MoneyMovePanelProps {
  token: string;
  accounts: AccountDto[];
  selectedAccountId: string | null;
  onSelectAccount: (accountId: string) => void;
  onTransactionComplete: () => Promise<void>;
  onUnauthorized: () => void;
}

export function MoneyMovePanel({
  token,
  accounts,
  selectedAccountId,
  onSelectAccount,
  onTransactionComplete,
  onUnauthorized
}: MoneyMovePanelProps) {
  const [tab, setTab] = useState<MoveTab>("deposit");
  const [toAccountId, setToAccountId] = useState("");
  const [amountInput, setAmountInput] = useState("");
  const [description, setDescription] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [retryKeyHint, setRetryKeyHint] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const inFlightRef = useRef(false);
  const pendingAttemptRef = useRef<PendingAttempt | null>(null);

  const accountId =
    selectedAccountId && accounts.some((acc) => acc.id === selectedAccountId)
      ? selectedAccountId
      : (accounts[0]?.id ?? "");

  function clearPendingAttempt() {
    pendingAttemptRef.current = null;
    setRetryKeyHint(null);
  }

  function switchTab(nextTab: MoveTab) {
    setTab(nextTab);
    setErrorMessage(null);
    setSuccessMessage(null);
    clearPendingAttempt();
  }

  const parsedMinor = parseMajorToMinorString(amountInput);
  const selectedSourceAccount = accounts.find((acc) => acc.id === accountId);
  const sameCurrencyDestinationOptions = accounts.filter(
    (acc) => acc.id !== accountId && acc.currency === selectedSourceAccount?.currency
  );

  async function submitMovement() {
    if (inFlightRef.current || isSubmitting) {
      return;
    }
    setErrorMessage(null);
    setSuccessMessage(null);

    if (!accountId) {
      setErrorMessage("Please select an account.");
      return;
    }

    if (!parsedMinor) {
      setErrorMessage("Enter a valid positive amount with up to 2 decimal places.");
      return;
    }

    if (tab === "transfer" && !toAccountId.trim()) {
      setErrorMessage("Please enter a destination account ID.");
      return;
    }

    const trimmedDescription = description.trim() || undefined;
    const trimmedTo = toAccountId.trim();
    const signature = JSON.stringify({
      tab,
      accountId,
      toAccountId: tab === "transfer" ? trimmedTo : "",
      amountMinor: parsedMinor,
      description: trimmedDescription ?? ""
    });

    const attempt = resolveAttemptKey(pendingAttemptRef.current, signature);
    pendingAttemptRef.current = attempt;

    inFlightRef.current = true;
    setIsSubmitting(true);

    try {
      const response =
        tab === "deposit"
          ? await apiClient.deposit(token, attempt.key, {
              accountId,
              amountMinor: parsedMinor,
              description: trimmedDescription
            })
          : tab === "withdrawal"
            ? await apiClient.withdraw(token, attempt.key, {
                accountId,
                amountMinor: parsedMinor,
                description: trimmedDescription
              })
            : await apiClient.transfer(token, attempt.key, {
                fromAccountId: accountId,
                toAccountId: trimmedTo,
                amountMinor: parsedMinor,
                description: trimmedDescription
              });

      clearPendingAttempt();
      setAmountInput("");
      setDescription("");
      if (tab === "transfer") {
        setToAccountId("");
      }
      setSuccessMessage(`Completed ${response.transaction.type} (${response.transaction.id}).`);
      await onTransactionComplete();
    } catch (error: unknown) {
      if (error instanceof ApiError && error.status === 401) {
        clearPendingAttempt();
        onUnauthorized();
        return;
      }

      if (isRetryableAttemptError(error)) {
        setRetryKeyHint(attempt.key);
        setErrorMessage(
          error instanceof ApiError
            ? `${error.message} — Retry will reuse the same Idempotency-Key.`
            : "Network error — Retry will reuse the same Idempotency-Key."
        );
      } else {
        clearPendingAttempt();
        setErrorMessage(error instanceof ApiError ? error.message : "Request failed.");
      }
    } finally {
      inFlightRef.current = false;
      setIsSubmitting(false);
    }
  }

  function handleFormSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    void submitMovement();
  }

  return (
    <section className="card">
      <h2>Move Money</h2>

      <div className="tabs" role="tablist">
        <button
          type="button"
          className={tab === "deposit" ? "tab active" : "tab"}
          onClick={() => {
            switchTab("deposit");
          }}
        >
          Deposit
        </button>
        <button
          type="button"
          className={tab === "withdrawal" ? "tab active" : "tab"}
          onClick={() => {
            switchTab("withdrawal");
          }}
        >
          Withdraw
        </button>
        <button
          type="button"
          className={tab === "transfer" ? "tab active" : "tab"}
          onClick={() => {
            switchTab("transfer");
          }}
        >
          Transfer
        </button>
      </div>

      {accounts.length === 0 ? (
        <p className="muted">Create a wallet account first to move money.</p>
      ) : (
        <form onSubmit={handleFormSubmit} className="stack">
          <label className="field">
            <span>{tab === "transfer" ? "From Account" : "Account"}</span>
            <select
              value={accountId}
              onChange={(event) => {
                onSelectAccount(event.target.value);
                clearPendingAttempt();
              }}
              required
            >
              {accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name} ({account.currency})
                </option>
              ))}
            </select>
          </label>

          {tab === "transfer" && (
            <div className="field">
              <label className="field">
                <span>Destination Account ID</span>
                <input
                  type="text"
                  required
                  value={toAccountId}
                  onChange={(event) => {
                    setToAccountId(event.target.value);
                    clearPendingAttempt();
                  }}
                  placeholder="Paste recipient wallet UUID"
                />
              </label>
              {sameCurrencyDestinationOptions.length > 0 && (
                <div className="quick-picks">
                  <span className="muted">Or own wallet:</span>
                  {sameCurrencyDestinationOptions.map((wallet) => (
                    <button
                      key={wallet.id}
                      type="button"
                      className="btn-link"
                      onClick={() => {
                        setToAccountId(wallet.id);
                        clearPendingAttempt();
                      }}
                    >
                      {wallet.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <label className="field">
            <span>Amount ({selectedSourceAccount?.currency ?? "INR"})</span>
            <input
              type="text"
              inputMode="decimal"
              required
              value={amountInput}
              onChange={(event) => {
                setAmountInput(event.target.value);
                clearPendingAttempt();
              }}
              placeholder="e.g. 100.00"
            />
            {parsedMinor && (
              <small className="muted">{parsedMinor} minor units</small>
            )}
          </label>

          <label className="field">
            <span>Description (optional)</span>
            <input
              type="text"
              maxLength={255}
              value={description}
              onChange={(event) => {
                setDescription(event.target.value);
                clearPendingAttempt();
              }}
              placeholder="Note for ledger entry"
            />
          </label>

          {errorMessage && (
            <div className="alert error" role="alert">
              <div>{errorMessage}</div>
              {retryKeyHint && (
                <div className="retry-meta">
                  <code className="mono-id">Key: {retryKeyHint}</code>
                </div>
              )}
            </div>
          )}

          {successMessage && (
            <div className="alert success" role="status">
              {successMessage}
            </div>
          )}

          <div className="inline-actions">
            <button type="submit" className="btn primary" disabled={isSubmitting}>
              {isSubmitting
                ? "Processing..."
                : retryKeyHint
                  ? "Retry Same Attempt"
                  : tab === "deposit"
                    ? "Submit Deposit"
                    : tab === "withdrawal"
                      ? "Submit Withdrawal"
                      : "Submit Transfer"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
