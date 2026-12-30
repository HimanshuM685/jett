-- Web searches an account made on `search_day` (UTC). The first 50 of a day are free.
ALTER TABLE accounts ADD COLUMN search_day date;
ALTER TABLE accounts ADD COLUMN searches integer NOT NULL DEFAULT 0;

-- What an answer was based on, [{"title", "url"}], and what the search for it cost (part of `charged`).
ALTER TABLE chat_messages ADD COLUMN sources jsonb;
ALTER TABLE chat_messages ADD COLUMN search_fee bigint;
-- The answer stopped at its length limit.
ALTER TABLE chat_messages ADD COLUMN cut_off boolean NOT NULL DEFAULT false;
