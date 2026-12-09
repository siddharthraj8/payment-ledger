import { useState, type SubmitEvent } from "react";
import { ApiError, apiClient, type AccountDto } from "../api/client.ts";
import { SUPPORTED_CURRENCIES, formatMinorAmount, type SupportedCurrency } from "../lib/money.ts";

interface AccountsPanelProps {
  token: string;
  accounts: AccountDto[];
  selectedAccountId: string | null;
  isLoading: boolean;
  onSelectAccount: (accountId: string) => void;
  onAccountCreated: (account: AccountDto) => void;
  onUnauthorized: () => void;
}

export function AccountsPanel({
  token,
  accounts,
  selectedAccountId,
  isLoading,
  onSelectAccount,
  onAccountCreated,
  onUnauthorized
}: AccountsPanelProps) {
  const [name, setName] = useState("");
  const [currency, setCurrency] = useState<SupportedCurrency>("INR");
  const [isCreating, setIsCreating] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  async function handleCreateAccount(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isCreating) {
      return;
    }
    setErrorMessage(null);
    setIsCreating(true);

    try {
      const { account } = await apiClient.createAccount(token, { name, currency });
      setName("");
      onAccountCreated(account);
    } catch (error: unknown) {
      if (error instanceof ApiError) {
        if (error.status === 401) {
          onUnauthorized();
          return;
        }
        setErrorMessage(error.message);
      } else {
        setErrorMessage("Network error while creating account.");
      }
    } finally {
      setIsCreating(false);
    }
  }

  async function handleCopyId(accountId: string) {
    try {
      await navigator.clipboard.writeText(accountId);
      setCopiedId(accountId);
      setTimeout(() => {
        setCopiedId((prev) => (prev === accountId ? null : prev));
      }, 1500);
    } catch {
      setCopiedId(null);
    }
  }

  return (
    <section className="card">
      <div className="section-header">
        <h2>Wallet Accounts</h2>
      </div>

      {isLoading ? (
        <p className="muted">Loading accounts...</p>
      ) : accounts.length === 0 ? (
        <p className="muted">No wallet accounts yet. Create one below to get started.</p>
      ) : (
        <div className="accounts-list">
          {accounts.map((account) => {
            const isSelected = account.id === selectedAccountId;
            return (
              <div
                key={account.id}
                className={isSelected ? "account-item selected" : "account-item"}
                onClick={() => {
                  onSelectAccount(account.id);
                }}
              >
                <div className="account-top">
                  <div>
                    <span className="account-name">{account.name}</span>
                    <span className="badge">{account.currency}</span>
                  </div>
                  <strong className="account-balance">
                    {formatMinorAmount(account.balanceMinor, account.currency)}
                  </strong>
                </div>
                <div className="account-meta">
                  <code className="mono-id">{account.id}</code>
                  <button
                    type="button"
                    className="btn-link"
                    onClick={(event) => {
                      event.stopPropagation();
                      void handleCopyId(account.id);
                    }}
                  >
                    {copiedId === account.id ? "Copied" : "Copy ID"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <form onSubmit={(event) => void handleCreateAccount(event)} className="create-account-form">
        <h3>New Wallet</h3>
        <div className="inline-row">
          <input
            type="text"
            required
            maxLength={100}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
            }}
            placeholder="Wallet name (e.g. Savings)"
            aria-label="Wallet name"
          />
          <select
            value={currency}
            onChange={(event) => {
              setCurrency(event.target.value as SupportedCurrency);
            }}
            aria-label="Currency"
          >
            {SUPPORTED_CURRENCIES.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </select>
          <button type="submit" className="btn secondary" disabled={isCreating}>
            {isCreating ? "Creating..." : "Create"}
          </button>
        </div>
        {errorMessage && (
          <div className="alert error" role="alert">
            {errorMessage}
          </div>
        )}
      </form>
    </section>
  );
}
