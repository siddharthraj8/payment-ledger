# Payment Ledger: SPEC

This file is the source of truth for the project. Read it at the start of every session. If the code and this file disagree, stop and ask before changing either.

## 1. Overview

A backend where money moves between accounts and the system never loses, creates, or double-counts money, even under concurrent and retried requests. A small React dashboard sits on top of the API.

Goal of the project: a deployed, well-tested, well-documented portfolio piece that demonstrates backend correctness (transactions, locking, idempotency, reconciliation).

## 2. Stack

- TypeScript (strict mode) on Node.js
- Hono (or Express) for the HTTP server
- PostgreSQL, raw SQL via the `postgres` library, no ORM
- Zod for validation
- Vitest for tests
- Docker Compose for local Postgres
- React + TypeScript + Vite for the frontend
- Deployment: managed Postgres (Neon or Supabase), API on any Node host, frontend on Vercel or Cloudflare

## 3. Core rules (never violate)

1. Money is stored as integers in the smallest currency unit (`bigint`), never floats.
2. Double-entry: every transaction consists of entries that sum to exactly zero.
3. Entries are immutable. Mistakes are fixed with a reversal transaction. Never UPDATE or DELETE entries or transactions.
4. The `entries` table is the source of truth. `accounts.balance_minor` is a cached value that must always equal the sum of that account's entries.
5. Every money movement runs inside a single database transaction. Any failure rolls back everything.
6. When locking multiple accounts, use `SELECT ... FOR UPDATE` in ascending id order to prevent deadlocks.
7. Every money-moving endpoint supports an `Idempotency-Key` header.
8. Wallet accounts can never go negative. System accounts can.

## 4. Working agreement for the agent

- Build one module at a time, in order. Do not start the next module or add features that were not requested.
- For each module: explain the plan and key decisions briefly, wait for approval, implement with tests, run the tests, summarize how to verify.
- Write code without comments. Use clear naming instead.
- Ask before deviating from this spec.
- After each module, explain in plain language the concepts an interviewer would ask about.
- Keep files small and organized.

## 5. Project structure

```
payment-ledger/
  SPEC.md
  README.md
  docker-compose.yml
  api/
    src/
      config/
      db/
        migrations/
        client.ts
        migrate.ts
        seed.ts
      middleware/
      routes/
      services/
      lib/
      app.ts
      server.ts
    tests/
    package.json
    tsconfig.json
  web/
    src/
    package.json
```

## 6. Data model

```sql
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id),
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('wallet', 'system')),
  currency char(3) NOT NULL,
  balance_minor bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'system' OR balance_minor >= 0),
  CHECK (kind = 'system' OR user_id IS NOT NULL)
);

CREATE TABLE transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type text NOT NULL CHECK (type IN ('deposit', 'withdrawal', 'transfer', 'reversal')),
  description text,
  reverses_id uuid UNIQUE REFERENCES transactions(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE entries (
  id bigserial PRIMARY KEY,
  transaction_id uuid NOT NULL REFERENCES transactions(id),
  account_id uuid NOT NULL REFERENCES accounts(id),
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE idempotency_keys (
  user_id uuid NOT NULL REFERENCES users(id),
  key text NOT NULL,
  request_hash text NOT NULL,
  status_code int,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

CREATE INDEX entries_account_idx ON entries (account_id, created_at DESC, id DESC);
CREATE INDEX entries_transaction_idx ON entries (transaction_id);
CREATE INDEX accounts_user_idx ON accounts (user_id);
```

Notes:
- `reverses_id UNIQUE` guarantees a transaction can be reversed only once.
- A null `status_code` in `idempotency_keys` means the request is still being processed.
- The "entries sum to zero per transaction" rule cannot be a plain CHECK. It is enforced in the posting function, verified by the reconcile endpoint, and optionally by a deferred constraint trigger.
- System accounts: one per currency, named `external-<CURRENCY>` (for example `external-INR`). Deposits debit the system account and credit the wallet. Withdrawals do the opposite.
- Sign convention: positive entry increases an account's balance, negative decreases it.

## 7. API

All routes except `/health`, `/auth/register`, and `/auth/login` require authentication. Money-moving routes require the `Idempotency-Key` header.

| Method | Path | Description |
| --- | --- | --- |
| GET | /health | Liveness check |
| POST | /auth/register | Create user |
| POST | /auth/login | Return token |
| POST | /accounts | Create a wallet account |
| GET | /accounts | List own accounts with balances |
| GET | /accounts/:id | Get one own account |
| POST | /deposits | Deposit into own account |
| POST | /withdrawals | Withdraw from own account |
| POST | /transfers | Transfer between accounts (source must be own) |
| POST | /transactions/:id/reverse | Reverse a transaction |
| GET | /accounts/:id/transactions | Cursor-paginated history with filters |
| GET | /admin/reconcile | Integrity checks (admin only) |

Request bodies:
- Deposit and withdrawal: `{ accountId, amountMinor, description? }`
- Transfer: `{ fromAccountId, toAccountId, amountMinor, description? }`

History query params: `cursor`, `limit` (max 100), `type`, `from`, `to`. Cursor is based on `(created_at, id)` for stable ordering.

Error format (all errors):
```json
{ "error": { "code": "INSUFFICIENT_FUNDS", "message": "Human readable message", "requestId": "..." } }
```

Status codes: 400 validation, 401 unauthenticated, 403 forbidden, 404 not found, 409 idempotency conflict in progress, 422 business rule violation (insufficient funds, currency mismatch, idempotency key reused with different body, already reversed), 429 rate limited.

## 8. Transfer flow (reference implementation)

1. Validate input: amount is a positive integer within the maximum, accounts differ, UUIDs are valid.
2. Claim the idempotency key by inserting it with `ON CONFLICT DO NOTHING`.
   - Key exists with a stored response and the same request hash: return the stored response.
   - Key exists with a different request hash: 422.
   - Key exists and is still processing: 409.
3. Begin a database transaction.
4. Lock both accounts with `SELECT ... FOR UPDATE ORDER BY id`.
5. Verify ownership of the source account and matching currencies.
6. Verify sufficient funds on the source wallet.
7. Insert the transaction row and two entries that sum to zero.
8. Update both cached balances.
9. Store the response against the idempotency key.
10. Commit. On any error, roll back.

## 9. Reconciliation checks

`GET /admin/reconcile` must verify and report:
1. For every account, `balance_minor` equals the sum of its entries.
2. For every transaction, the sum of its entries is zero.
3. Across all accounts in a currency, total balances sum to zero.

Response lists each check with `ok: boolean` and a list of offending ids when not ok.

## 10. Testing requirements

- Unit and integration tests for every module, written with the module.
- Tests run against a real Postgres database (a separate test database), not mocks.
- Required scenario tests:
  - Concurrent transfers (about 100 parallel) between a few accounts: no negative balances, reconcile passes, total conserved.
  - Opposing transfers (A to B and B to A at once): no deadlock.
  - Idempotency: 10 parallel identical requests create exactly one transaction.
  - Reversal restores balances, and a second reversal is rejected.
  - Ownership: user A cannot read or spend from user B's account.
  - Constraint tests: database rejects negative wallet balance and zero-amount entries.

## 11. Modules

Build in order. Each module is done only when all of its "Done when" checks pass.

### Module 0: Project setup
Build: `api` and `web` folders, TypeScript strict, Hono, Postgres via Docker Compose, Zod-validated env config, Vitest, ESLint, `/health` endpoint.
Done when: `docker compose up` starts the database, the API boots, `/health` returns 200, and one placeholder test passes.

### Module 1: Schema and migrations
Build: migration runner, ordered SQL migrations for all tables in section 6, seed script creating system accounts per supported currency.
Done when: migrations run cleanly on an empty database, constraints reject invalid rows (negative wallet balance, zero-amount entry), and seeding is repeatable without duplicates.

### Module 2: Authentication
Build: register and login, argon2 hashing, JWT, auth middleware attaching `userId` and `role` to context, Zod validation.
Done when: register, login, and a protected route work; missing or invalid token returns 401; duplicate email is rejected; passwords never appear in responses or logs.

### Module 3: Accounts
Build: create account, list accounts, get account, all scoped to the authenticated user. Currency validation.
Done when: user A cannot read user B's accounts, and invalid currency codes are rejected.

### Module 4: Ledger core, deposits, withdrawals
Build: a single posting function `postEntries(tx, entries)` that asserts the sum is zero, inserts the transaction and entries, and updates cached balances. Deposit and withdrawal endpoints built on it using the system account as counterparty.
Done when: deposit increases balance, withdrawal decreases it, overdraft is rejected with 422, and every created transaction sums to zero.

### Module 5: Transfers with locking
Build: `POST /transfers` following section 8 steps 3 to 8 (idempotency comes next module).
Done when: transfers work, insufficient funds returns 422, same-account and currency-mismatch transfers are rejected, and the opposing concurrent transfer test passes without deadlock.

### Module 6: Idempotency
Build: idempotency middleware on all money-moving endpoints, race-safe key claiming, stored responses replayed on retry.
Done when: the same request sent 10 times in parallel creates exactly one transaction, a reused key with a different body returns 422, and an in-flight duplicate returns 409.

### Module 7: Reversals and history
Build: `POST /transactions/:id/reverse` creating the opposite transaction linked by `reverses_id`. `GET /accounts/:id/transactions` with cursor pagination and type and date filters.
Done when: reversal restores balances, a second reversal is rejected, a reversal that would overdraw a wallet is handled per rule 8, and pagination across 50 or more rows has no duplicates or gaps.

### Module 8: Reconciliation and integrity
Build: `GET /admin/reconcile` with the three checks in section 9 and an admin role check.
Done when: it reports clean on healthy data, detects a deliberately corrupted balance in a test, and returns 403 for non-admins.

### Module 9: Concurrency stress suite
Build: integration test with about 100 concurrent random transfers among 5 accounts followed by invariant assertions. Output timing and success counts.
Done when: the suite passes 10 consecutive runs. Save the output for the README.

### Module 10: Hardening
Build: rate limiting on write endpoints, global error handler using the section 7 format, request-id logging, maximum amount limit, graceful shutdown.
Done when: rate limit returns 429, all errors share one JSON shape, and no stack traces leak in production mode.

### Module 11: Frontend
Build: React app with login and register, accounts list, deposit, withdraw, and transfer forms (new idempotency key per submit attempt, reused on retry of the same attempt), paginated history with filters, loading and error states, typed API client.
Done when: the full flow works end to end in the browser and double-clicking submit does not create two transfers.

### Module 12: Deployment and README
Build: API Dockerfile, managed Postgres, deployed frontend and API, demo user, README.
Done when: a stranger can open the live link, log in with the demo account, and make a transfer.

## 12. README requirements

- One-paragraph description and live link with demo credentials
- Architecture diagram and schema
- Design decisions: double-entry, integer money, immutability, cached balances
- How double-spend and deadlocks are prevented
- How idempotency works
- Concurrency stress test results
- How to run locally and run tests

## 13. Optional upgrades (only after Module 12)

- Multi-currency transfers with an exchange-rate table
- Nightly scheduled reconciliation job
- Audit log of who initiated what
- Webhooks on completed transfers with retries
