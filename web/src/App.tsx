import { useCallback, useEffect, useState } from "react";
import { ApiError, apiClient, type AccountDto, type AuthResponse, type UserDto } from "./api/client.ts";
import { AccountsPanel } from "./components/AccountsPanel.tsx";
import { AuthForm } from "./components/AuthForm.tsx";
import { HistoryPanel } from "./components/HistoryPanel.tsx";
import { MoneyMovePanel } from "./components/MoneyMovePanel.tsx";

const SESSION_STORAGE_KEY = "payment_ledger_session";

interface StoredSession {
  token: string;
  user: UserDto;
}

function loadStoredSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<StoredSession>;
    if (typeof parsed.token === "string" && parsed.user && typeof parsed.user.id === "string") {
      return { token: parsed.token, user: parsed.user };
    }
    return null;
  } catch {
    return null;
  }
}

export function App() {
  const [session, setSession] = useState<StoredSession | null>(() => loadStoredSession());
  const [accounts, setAccounts] = useState<AccountDto[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const [isLoadingAccounts, setIsLoadingAccounts] = useState(false);
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [historyRefreshTrigger, setHistoryRefreshTrigger] = useState(0);

  const handleLogout = useCallback(() => {
    localStorage.removeItem(SESSION_STORAGE_KEY);
    setSession(null);
    setAccounts([]);
    setSelectedAccountId(null);
    setAccountsError(null);
  }, []);

  const loadAccounts = useCallback(
    async (isCancelled: () => boolean) => {
      if (!session) {
        return;
      }
      if (!isCancelled()) {
        setIsLoadingAccounts(true);
        setAccountsError(null);
      }
      try {
        const response = await apiClient.listAccounts(session.token);
        if (isCancelled()) {
          return;
        }
        setAccounts(response.accounts);
        setSelectedAccountId((prev) => {
          if (prev && response.accounts.some((acc) => acc.id === prev)) {
            return prev;
          }
          return response.accounts[0]?.id ?? null;
        });
      } catch (error: unknown) {
        if (isCancelled()) {
          return;
        }
        if (error instanceof ApiError && error.status === 401) {
          handleLogout();
          return;
        }
        setAccountsError(error instanceof ApiError ? error.message : "Failed to load accounts.");
      } finally {
        if (!isCancelled()) {
          setIsLoadingAccounts(false);
        }
      }
    },
    [handleLogout, session]
  );

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        void loadAccounts(() => cancelled);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loadAccounts]);

  function handleAuthenticated(auth: AuthResponse) {
    const nextSession: StoredSession = { token: auth.token, user: auth.user };
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(nextSession));
    setSession(nextSession);
  }

  async function handleTransactionComplete() {
    await loadAccounts(() => false);
    setHistoryRefreshTrigger((prev) => prev + 1);
  }

  if (!session) {
    return <AuthForm onAuthenticated={handleAuthenticated} />;
  }

  const selectedAccount = accounts.find((acc) => acc.id === selectedAccountId) ?? null;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <h1>Payment Ledger</h1>
          <span className="muted">{session.user.email}</span>
        </div>
        <button type="button" className="btn secondary" onClick={handleLogout}>
          Logout
        </button>
      </header>

      {accountsError && (
        <div className="alert error" role="alert">
          {accountsError}
        </div>
      )}

      <main className="dashboard-grid">
        <div className="left-col">
          <AccountsPanel
            token={session.token}
            accounts={accounts}
            selectedAccountId={selectedAccountId}
            isLoading={isLoadingAccounts}
            onSelectAccount={setSelectedAccountId}
            onAccountCreated={(created) => {
              setAccounts((prev) => [...prev, created]);
              setSelectedAccountId(created.id);
            }}
            onUnauthorized={handleLogout}
          />
          <MoneyMovePanel
            token={session.token}
            accounts={accounts}
            selectedAccountId={selectedAccountId}
            onSelectAccount={setSelectedAccountId}
            onTransactionComplete={handleTransactionComplete}
            onUnauthorized={handleLogout}
          />
        </div>

        <HistoryPanel
          token={session.token}
          account={selectedAccount}
          refreshTrigger={historyRefreshTrigger}
          onReversed={handleTransactionComplete}
          onUnauthorized={handleLogout}
        />
      </main>
    </div>
  );
}
