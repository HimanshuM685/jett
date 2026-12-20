-- Amounts are in the asset's base units (testnet USDC: 7 decimals).
-- user_id is the id Neon Auth gives the signed-in user.

CREATE TABLE accounts (
    user_id           text PRIMARY KEY,
    -- Where this user's node earnings are paid (G... address).
    payout_address    text,
    -- Set only for a wallet Jett generated: AES-256-GCM, iv:tag:ciphertext in hex.
    wallet_secret_enc text,
    balance           bigint NOT NULL DEFAULT 0 CHECK (balance >= 0),
    created_at        timestamptz NOT NULL DEFAULT now()
);

-- Only a sha256 of each secret is stored; the secret is shown once.
CREATE TABLE api_keys (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    text NOT NULL REFERENCES accounts,
    hash       text NOT NULL UNIQUE,
    prefix     text NOT NULL,
    name       text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
);

CREATE TABLE node_tokens (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    text NOT NULL REFERENCES accounts,
    hash       text NOT NULL UNIQUE,
    prefix     text NOT NULL,
    name       text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
);

-- One row per x402 settlement; the hash as key means a top-up is never credited twice.
CREATE TABLE topups (
    tx_hash    text PRIMARY KEY,
    user_id    text NOT NULL REFERENCES accounts,
    payer      text NOT NULL,
    amount     bigint NOT NULL CHECK (amount > 0),
    created_at timestamptz NOT NULL DEFAULT now()
);

-- One row per answered call, paid from credit (user_id) or per call over x402 (x402_tx).
CREATE TABLE jobs (
    id         uuid PRIMARY KEY,
    user_id    text REFERENCES accounts,
    payer      text NOT NULL,
    x402_tx    text,
    node_owner text NOT NULL REFERENCES accounts,
    model      text NOT NULL,
    tokens     bigint NOT NULL,
    charged    bigint NOT NULL,
    node_share bigint NOT NULL,
    fee        bigint NOT NULL,
    receipt    text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_node_owner ON jobs (node_owner);
CREATE INDEX jobs_user ON jobs (user_id, created_at DESC);

-- A payout transaction's hash is saved as pending before it is sent.
CREATE TABLE payouts (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    text NOT NULL REFERENCES accounts,
    address    text NOT NULL,
    amount     bigint NOT NULL CHECK (amount > 0),
    tx_hash    text NOT NULL,
    status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payouts_user ON payouts (user_id);
CREATE INDEX payouts_pending ON payouts (tx_hash) WHERE status = 'pending';

-- What each contributor earned and was paid. owed = earned - committed.
CREATE VIEW contributor_totals AS
SELECT a.user_id,
       a.payout_address,
       COALESCE(j.jobs, 0)::bigint    AS jobs,
       COALESCE(j.tokens, 0)::bigint  AS tokens,
       COALESCE(j.earned, 0)::bigint  AS earned,
       COALESCE(p.paid, 0)::bigint    AS paid,
       (COALESCE(j.earned, 0) - COALESCE(p.committed, 0))::bigint AS owed
FROM accounts a
LEFT JOIN (SELECT node_owner, count(*) AS jobs, sum(tokens) AS tokens, sum(node_share) AS earned
           FROM jobs GROUP BY node_owner) j ON j.node_owner = a.user_id
LEFT JOIN (SELECT user_id,
                  sum(amount) FILTER (WHERE status = 'sent') AS paid,
                  sum(amount) FILTER (WHERE status <> 'failed') AS committed
           FROM payouts GROUP BY user_id) p ON p.user_id = a.user_id;
