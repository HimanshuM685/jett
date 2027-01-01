-- What the model reads in place of the chat up to and including this answer, once all of it no longer
-- fits, and what writing it cost.
ALTER TABLE chat_messages ADD COLUMN summary text;
ALTER TABLE chat_messages ADD COLUMN summary_charged bigint;
