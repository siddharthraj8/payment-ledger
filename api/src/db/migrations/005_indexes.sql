CREATE INDEX entries_account_idx ON entries (account_id, created_at DESC, id DESC);
CREATE INDEX entries_transaction_idx ON entries (transaction_id);
CREATE INDEX accounts_user_idx ON accounts (user_id);
CREATE UNIQUE INDEX accounts_system_currency_idx ON accounts (currency) WHERE kind = 'system';
