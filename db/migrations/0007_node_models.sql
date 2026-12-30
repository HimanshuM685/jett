-- The models a contributor picked for each computer. The coordinator reads them at every heartbeat
-- and tells the node, which downloads and runs them.
ALTER TABLE node_tokens ADD COLUMN models text[] NOT NULL DEFAULT '{}';
-- Computers added before keep what they last ran.
UPDATE node_tokens t SET models = s.models
FROM (SELECT DISTINCT ON (node_id) node_id, models FROM node_sessions ORDER BY node_id, connected_at DESC) s
WHERE s.node_id = t.id;

-- What the node last said about each picked model (the Report message in proto.rs): downloading, ready, ...
-- Empty for nodes that are too old to say, and until a node's first report.
ALTER TABLE node_sessions ADD COLUMN report jsonb;

-- When the call can no longer be running, so what it held goes back. Long prompts take long to read.
ALTER TABLE holds ADD COLUMN expires_at timestamptz NOT NULL DEFAULT now() + interval '8 minutes';

-- The tokens an answer was charged for: the whole chat up to and including it.
ALTER TABLE chat_messages ADD COLUMN tokens bigint;
