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
