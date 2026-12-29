-- When each node was connected. A node is one node token: one machine a contributor added.
-- The coordinator moves last_seen forward at every heartbeat (20 s) while the node answers.
CREATE TABLE node_sessions (
    id           uuid PRIMARY KEY,
    node_id      uuid NOT NULL REFERENCES node_tokens,
    models       text[] NOT NULL,
    -- Two-letter code looked up from the address the node connected from. The address is not kept.
    country      text,
    connected_at timestamptz NOT NULL DEFAULT now(),
    last_seen    timestamptz NOT NULL DEFAULT now(),
    -- Not set if the coordinator itself stopped: the session then ended at last_seen.
    ended_at     timestamptz
);
CREATE INDEX node_sessions_node ON node_sessions (node_id, connected_at DESC);

-- The node that answered. Empty for calls answered before this migration.
ALTER TABLE jobs ADD COLUMN node_id uuid REFERENCES node_tokens;
CREATE INDEX jobs_node ON jobs (node_id);

-- One row per node that has ever connected, removed ones included.
-- up_secs of window_secs is its uptime: the last 30 days, or since it first connected if that is later.
CREATE VIEW node_status AS
WITH s AS (
    SELECT *,
           ended_at IS NULL AND last_seen > now() - interval '90 seconds' AS online
    FROM node_sessions
), spans AS (
    SELECT node_id, online, connected_at,
           GREATEST(connected_at, CASE WHEN online THEN now() ELSE COALESCE(ended_at, last_seen) END) AS until
    FROM s
), up AS (
    -- range_agg merges overlaps, so two connections at once count once
    SELECT node_id, range_agg(tstzrange(GREATEST(connected_at, now() - interval '30 days'), until)) AS spans
    FROM spans WHERE until > now() - interval '30 days' GROUP BY node_id
), latest AS (
    SELECT DISTINCT ON (node_id) node_id, online, connected_at, models, country
    FROM s ORDER BY node_id, online DESC, connected_at DESC
), overall AS (
    SELECT node_id, min(connected_at) AS first_seen, max(until) AS last_seen FROM spans GROUP BY node_id
), work AS (
    SELECT node_id, count(*) AS jobs, sum(tokens) AS tokens, sum(node_share) AS earned
    FROM jobs WHERE node_id IS NOT NULL GROUP BY node_id
)
SELECT t.id, t.user_id, t.revoked_at, a.payout_address,
       l.online, l.models, l.country,
       l.connected_at, o.first_seen, o.last_seen,
       COALESCE((SELECT sum(extract(epoch FROM upper(r) - lower(r))) FROM up, unnest(up.spans) r
                 WHERE up.node_id = t.id), 0)::bigint AS up_secs,
       extract(epoch FROM now() - GREATEST(o.first_seen, now() - interval '30 days'))::bigint AS window_secs,
       COALESCE(w.jobs, 0)::bigint   AS jobs,
       COALESCE(w.tokens, 0)::bigint AS tokens,
       COALESCE(w.earned, 0)::bigint AS earned
FROM node_tokens t
JOIN accounts a USING (user_id)
JOIN latest l ON l.node_id = t.id
JOIN overall o ON o.node_id = t.id
LEFT JOIN work w ON w.node_id = t.id;
