-- Credit a user takes back out, paid from the treasury to their account wallet.
-- The amount leaves accounts.balance in the same transaction that saves the row as pending;
-- a withdrawal that fails puts it back.
CREATE TABLE withdrawals (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    text NOT NULL REFERENCES accounts,
    address    text NOT NULL,
    amount     bigint NOT NULL CHECK (amount > 0),
    tx_hash    text NOT NULL UNIQUE,
    status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX withdrawals_user ON withdrawals (user_id, created_at DESC);
