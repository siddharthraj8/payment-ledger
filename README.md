# Payment Ledger

A double-entry payment ledger API and React frontend built with TypeScript, Express, and raw SQL on PostgreSQL (`postgres`, no ORM). Built so money can't be lost, double-spent, or deadlocked under concurrent requests or network retries.

**Live demo:** https://payment-ledger-swart.vercel.app  
**API:** https://payment-ledger-nodl.onrender.com (Render free tier, so the first request after idle takes ~50s to wake up)  
**Demo account:** `demo@paymentledger.dev` / `DemoPass123!`  
Starts with a funded `Primary Wallet` (₹1,000.00) and a `Savings Wallet` (₹0.00) so you can test deposits, withdrawals, transfers, history filters, and reversals right away.

## Architecture

```mermaid
flowchart LR
  Web["React Frontend (web/)"] -->|"JSON + JWT + Idempotency-Key"| API["Express API (api/)"]
  API --> MW["Auth, Rate Limit & Idempotency"]
  MW --> Svc["Ledger Services"]
  Svc -->|"Raw SQL in DB tx"| DB[("PostgreSQL")]
  Admin["Admin"] -->|"GET /admin/reconcile"| Reconcile["Read-only Reconcile"]
  Reconcile --> DB
```

## Schema

```mermaid
erDiagram
  users ||--o{ accounts : owns
  users ||--o{ transactions : creates
  users ||--o{ idempotency_keys : owns
  transactions ||--o{ entries : has
  transactions |o--o| transactions : reverses
  accounts ||--o{ entries : records

  users {
    uuid id PK
    text email UK
    text password_hash
    text role
    timestamptz created_at
  }

  accounts {
    uuid id PK
    uuid user_id FK
    text name
    text kind
    char3 currency
    bigint balance_minor
    timestamptz created_at
  }

  transactions {
    uuid id PK
    text type
    text description
    uuid reverses_id UK
    uuid created_by FK
    timestamptz created_at
  }

  entries {
    bigserial id PK
    uuid transaction_id FK
    uuid account_id FK
    bigint amount_minor
    timestamptz created_at
  }

  idempotency_keys {
    uuid user_id PK
    text key PK
    text request_hash
    int status_code
    jsonb response_body
    timestamptz created_at
  }
```

Database constraints in `api/src/db/migrations/`:
- Wallet accounts require a `user_id` and have `CHECK (kind = 'system' OR balance_minor >= 0)`. Each supported currency (`INR`, `USD`, `EUR`) has one `system` account (`external-INR`, etc.), enforced with a partial unique index.
- Entries require `amount_minor <> 0` and are indexed on `(account_id, created_at DESC, id DESC)` for cursor pagination.
- `transactions.reverses_id` is `UNIQUE`, so a transaction can only be reversed once.

## Design decisions

- **Double-entry (`postEntries`):** Every deposit, withdrawal, transfer, and reversal goes through one helper, `postEntries(tx, entries, metadata)`, inside an existing DB transaction. It rejects any batch of entries whose `bigint` amounts don't sum to `0`. Deposits and withdrawals use the currency's `system` account as the counterparty.
- **Integer money:** Amounts and balances are stored as Postgres `bigint` in minor units (paise/cents) and sent over JSON as strings. Neither the API nor the frontend uses `float` or JS `number` math on money.
- **Immutability:** Nothing updates or deletes `transactions` or `entries`. Mistakes are corrected via `POST /transactions/:id/reverse`, which inserts a new `reversal` transaction with negated entries pointing to the original via `reverses_id` (and fails with `422` if reversing would push a wallet below `0`).
- **Cached balances:** `entries` is the source of truth, and `accounts.balance_minor` is updated in the same transaction so reads and `CHECK` constraints stay fast. `GET /admin/reconcile` verifies in a `REPEATABLE READ READ ONLY` transaction that every account balance matches its entries sum, every transaction sums to `0`, and every currency sums to `0` across all accounts.

## Preventing double-spend and deadlocks

- **Double-spend:** Every money movement runs in a single DB transaction and locks the affected accounts with `SELECT ... FROM accounts WHERE id = ANY(...) ORDER BY id ASC FOR UPDATE` before reading `balance_minor`. If two withdrawals or transfers hit the same wallet at once, the second waits for the first to commit, reads the updated balance, and fails with `422 INSUFFICIENT_FUNDS`. The `balance_minor >= 0` constraint enforces the same rule at the database level.
- **Deadlocks:** Account rows are always locked in ascending UUID order (`ORDER BY id ASC`). If `A -> B` and `B -> A` run concurrently, both lock the smaller UUID first, so neither can hold one row while waiting on the other.

## How idempotency works

Money-moving routes (`POST /deposits`, `POST /withdrawals`, `POST /transfers`, `POST /transactions/:id/reverse`) require an `Idempotency-Key` header:

1. Before running the handler, the middleware hashes `{ method, path, body }` (SHA-256) and runs `INSERT INTO idempotency_keys (user_id, key, request_hash) ... ON CONFLICT (user_id, key) DO NOTHING`. Claiming with an `INSERT` avoids the race condition in a `SELECT` then `INSERT`.
2. If the key already exists:
   - Different request hash -> `422`
   - `status_code IS NULL` (in flight) -> `409` (rows stuck `NULL` past 60s from a crashed process are cleaned up so retries can proceed)
   - Completed row -> returns the saved `status_code` and JSON response without re-running the transaction
3. If the handler throws before finishing, the middleware deletes the incomplete row so the client can safely retry.
4. On the frontend, each form submission generates one UUID for `Idempotency-Key`, disables the submit button while pending, and reuses the same key if the user retries after a network error, `409`, or `5xx`.

## Concurrency stress test

`api/tests/stress.test.ts` funds 5 `INR` wallets with `10,000` minor units each (`50,000` total), fires 100 random concurrent transfers via `Promise.all`, and checks that no wallet goes negative, total money stays `50,000`, and `/admin/reconcile` passes all three checks. Output from 10 consecutive runs (`STRESS_SEED=1` to `10`):

```text
Run 1:  [stress] seed=1  total=100 succeeded=54 expected_failures=46 elapsed_ms=1183
Run 2:  [stress] seed=2  total=100 succeeded=52 expected_failures=48 elapsed_ms=1201
Run 3:  [stress] seed=3  total=100 succeeded=64 expected_failures=36 elapsed_ms=1237
Run 4:  [stress] seed=4  total=100 succeeded=57 expected_failures=43 elapsed_ms=1167
Run 5:  [stress] seed=5  total=100 succeeded=55 expected_failures=45 elapsed_ms=1201
Run 6:  [stress] seed=6  total=100 succeeded=52 expected_failures=48 elapsed_ms=1128
Run 7:  [stress] seed=7  total=100 succeeded=49 expected_failures=51 elapsed_ms=1091
Run 8:  [stress] seed=8  total=100 succeeded=49 expected_failures=51 elapsed_ms=1091
Run 9:  [stress] seed=9  total=100 succeeded=59 expected_failures=41 elapsed_ms=1170
Run 10: [stress] seed=10 total=100 succeeded=54 expected_failures=46 elapsed_ms=1168
```

## Running locally

Requires Node.js 22+ and Docker (for local Postgres).

1. Start PostgreSQL:
   ```bash
   docker compose up -d
   ```

2. Configure and start the API (`http://localhost:3000`):
   ```bash
   cd api
   cp .env.example .env
   npm ci
   npm run migrate
   npm run seed
   npm run seed:demo
   npm run dev
   ```

3. Configure and start the frontend (`http://localhost:5173`):
   ```bash
   cd web
   cp .env.example .env
   npm ci
   npm run dev
   ```

## Running tests

Backend tests run against a real `payment_ledger_test` Postgres database (created by Docker Compose):

```bash
cd api
npm run build
npm run lint
npm test
```

Frontend typecheck, build, lint, and unit tests:

```bash
cd web
npm run build
npm run lint
npm test
```
