-- Credit taken from a balance for a call still running. The row goes when the call is recorded or
-- refunded; one left behind by a crash is refunded by the coordinator's sweep.
CREATE TABLE holds (
    id         uuid PRIMARY KEY,
    user_id    text NOT NULL REFERENCES accounts,
    amount     bigint NOT NULL CHECK (amount > 0),
    created_at timestamptz NOT NULL DEFAULT now()
);
