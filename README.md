# Payment Ledger

A double-entry financial ledger backend and React dashboard built with TypeScript (strict mode), Express, raw PostgreSQL (`postgres`, no ORM), Zod, and Vitest. Designed so money is never lost, created out of thin air, or double-counted—even under concurrent transfers, opposing lock contention, process crashes, or retried network requests.

**Live Demo:** https://payment-ledger-swart.vercel.app (API: https://payment-ledger-nodl.onrender.com)  
**Demo Credentials:** `demo@paymentledger.dev` / `DemoPass123!`  
*(Pre-seeded with a funded `Primary Wallet` (`₹1,000.00` initial seed) and a `Savings Wallet` so you can immediately try transfers, deposits, withdrawals, history filters, and reversals.)*

---

## Architecture

```mermaid
flowchart LR
  User["Browser (React + TypeScript + Vite)"] -->|"HTTPS JSON + Bearer JWT + Idempotency-Key"| API["Express API (TypeScript Strict)"]
  API -->|"Auth & Rate Limit"| MW["Middleware (Auth, Rate Limit, Idempotency, Error Handler)"]
  MW -->|"Single DB Transaction"| Services["Ledger Services (postEntries, Transfers, Reversals)"]
  Services -->|"Raw SQL (postgres)"| PG[("PostgreSQL 16 (ACID, Row Locks, CHECK Constraints)")]
  Admin["Admin CLI / Reconcile"] -->|"GET /admin/reconcile"| Reconcile["REPEATABLE READ Snapshot Queries"]
  Reconcile --> PG
```

---

## Data Model

Every financial mutation posts balanced entries inside a single database transaction:

```mermaid
erDiagram
  users ||--o{ accounts : owns
  users ||--o{ transactions : initiates
  users ||--o{ idempotency_keys : claims
  transactions ||--o{ entries : contains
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

**Core tables & indexes (`api/src/db/migrations/`):**
- `accounts`: `CHECK (kind = 'system' OR balance_minor >= 0)` and `CHECK (kind = 'system' OR user_id IS NOT NULL)`. One `system` counterparty per currency (`external-INR`, `external-USD`, `external-EUR`) enforced by a partial unique index `accounts_system_currency_idx ON accounts (currency) WHERE kind = 'system'`.
- `entries`: `CHECK (amount_minor <> 0)` and composite index `(account_id, created_at DESC, id DESC)` powering microsecond-exact keyset pagination.
- `transactions`: `reverses_id uuid UNIQUE` guarantees a transaction can be reversed at most once, even under concurrent reversal requests.

---

## Core Design Decisions

1. **Double-Entry Bookkeeping (`postEntries`):** Every transaction (`deposit`, `withdrawal`, `transfer`, `reversal`) posts at least two non-zero signed entries whose `bigint` sum equals `0n`. Deposits debit `external-<CURRENCY>` and credit the user wallet; withdrawals do the opposite.
2. **Integer Money (`bigint` Minor Units):** Amounts and balances are stored as PostgreSQL `bigint` in minor units (paise/cents) and transported over JSON as base-10 integer strings to preserve full 64-bit precision without IEEE 754 float rounding or `Number.MAX_SAFE_INTEGER` loss. The frontend parses major units (`"19.99"`) strictly by string splitting + `BigInt`.
3. **Append-Only Immutability:** `entries` and `transactions` are never `UPDATE`d or `DELETE`d. Corrections create a new `reversal` transaction with negated entries linked via `reverses_id`, obeying the wallet non-negative rule (unless reversing into a `system` account, which may go negative).
4. **Cached Balances (`accounts.balance_minor`):** `entries` is the source of truth; `accounts.balance_minor` is updated atomically inside the same transaction as `postEntries` for fast balance reads and `CHECK` enforcement, and continuously verified by `GET /admin/reconcile` in a `REPEATABLE READ READ ONLY` snapshot.

---

## Preventing Double-Spend & Deadlocks

- **Double-spend protection:** Money-moving operations run inside `db.begin` (`READ COMMITTED`) and acquire row-level exclusive locks via `SELECT ... FROM accounts WHERE id = ANY(...) ORDER BY id ASC FOR UPDATE` **before** reading `balance_minor`. Concurrent withdrawals or transfers from the same source wallet serialize behind the row lock; the second transaction reads the post-commit balance and fails cleanly with `422 INSUFFICIENT_FUNDS`. PostgreSQL's `CHECK (kind = 'system' OR balance_minor >= 0)` acts as a final defense-in-depth guardrail.
- **Deadlock elimination:** Whenever locking two or more accounts (e.g., `A -> B` and `B -> A` running concurrently), both transactions acquire locks in deterministic ascending UUID order (`ORDER BY id ASC`). Because a cycle cannot exist in a strictly ordered lock graph, opposing concurrent transfers complete without `40P01` deadlocks.

---

## How Idempotency Works

Every money-moving route (`POST /deposits`, `POST /withdrawals`, `POST /transfers`, `POST /transactions/:id/reverse`) requires an `Idempotency-Key` header:

1. **Atomic Claim (`INSERT ... ON CONFLICT DO NOTHING`):** Before processing, the middleware inserts `(user_id, key, request_hash)` where `request_hash` is the SHA-256 of canonicalized `{ method, path, body }`. Never `SELECT` then `INSERT` (which has a check-then-insert race).
2. **Conflict Resolution:**
   - Different `request_hash` -> `422 IDEMPOTENCY_KEY_REUSED` (prevents reusing a key for a different amount, recipient, or endpoint).
   - `status_code IS NULL` -> `409 IDEMPOTENCY_IN_PROGRESS` (unless older than the stale timeout, evaluated against PostgreSQL `now()`, which recovers crashed claims).
   - Stored `status_code` -> immediately replays the exact `(status_code, response_body)` without re-executing the transaction.
3. **Failure Cleanup:** If processing throws before the handler succeeds (`!handlerSucceeded`), the middleware deletes the `status_code IS NULL` row so transient/business failures never leave a key stuck in `409`.
4. **Frontend Retry Safety:** The React client generates one UUID per logical submit attempt, blocks double-clicks synchronously via `useRef` + disabled submit button, and preserves the exact same `Idempotency-Key` when retrying after a network error, `409`, or `5xx`.

---

## Concurrency Stress Test Results

Tested via `api/tests/stress.test.ts`: 5 funded `INR` wallets (`10,000` minor units each = `50,000` total) receiving **100 concurrent random transfers** (`500`–`15,000` minor units) via `Promise.all`, followed by non-negative wallet checks, conservation of `50,000`, and `GET /admin/reconcile` passing all three checks across **10 consecutive runs** (`1,000` concurrent transfers total, 0 unexpected errors, 0 deadlocks):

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

---

## Running Locally

### Prerequisites
- Node.js 22+
- Docker Desktop (for local PostgreSQL 16 with `payment_ledger` and `payment_ledger_test`)

### 1. Start PostgreSQL
```bash
docker compose up -d
```

### 2. Configure & Start the API
```bash
cd api
cp .env.example .env
npm ci
npm run migrate
npm run seed
npm run seed:demo
npm run dev
```
The API listens on `http://localhost:3000`.

### 3. Configure & Start the Frontend
```bash
cd web
cp .env.example .env
npm ci
npm run dev
```
Open `http://localhost:5173` and log in with `demo@paymentledger.dev` / `DemoPass123!` (or register a new account).

---

## Running Tests & Verification

All backend tests run against the real `payment_ledger_test` PostgreSQL database (never mocks):

```bash
cd api
npm run build
npm run lint
npm test
```

Run the frontend unit tests, typecheck, and production bundle:

```bash
cd web
npm run build
npm run lint
npm test
```

Reproduce a specific stress test schedule:
```bash
cd api
STRESS_SEED=7 npx vitest run tests/stress.test.ts
```

Promote a user to admin and run reconciliation:
```bash
cd api
npm run promote-admin -- demo@paymentledger.dev
```

---

## Production Deployment

1. **Managed Postgres (Neon or Supabase):** Create a database and copy its TLS connection string (`postgresql://...?sslmode=require`).
2. **API Host (Render / Fly.io / Railway via `api/Dockerfile` or `render.yaml`):**
   - Set `NODE_ENV=production`, `DATABASE_URL=<managed-postgres-url>`, a strong random `JWT_SECRET` (32+ chars), strict `CORS_ORIGIN=https://<your-frontend-domain>`, and optionally `SEED_DEMO=true`.
   - Container boot runs `node dist/startProd.js`, which applies pending migrations, seeds system accounts (`INR`, `USD`, `EUR`), seeds the demo user when `SEED_DEMO=true`, and starts the Express server with graceful `SIGTERM` shutdown.
3. **Frontend Host (Vercel or Cloudflare Pages):**
   - Root directory: `web`, build command: `npm run build`, output directory: `dist` (`web/vercel.json` handles SPA routing).
   - Set `VITE_API_BASE_URL=https://<your-api-domain>`.
4. **Post-Deploy Verification:**
   - Open your live URL in an incognito window, sign in as `demo@paymentledger.dev` / `DemoPass123!`, and transfer between `Primary Wallet` and `Savings Wallet`.
   - Promote an admin (`DATABASE_URL=<prod-url> npm run promote-admin -- <email>`) and verify `GET /admin/reconcile` returns `"ok": true`.
