-- Chats people have on the web app. The calls themselves are charged and recorded in jobs, like any other.
CREATE TABLE chats (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    text NOT NULL REFERENCES accounts,
    title      text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chats_user ON chats (user_id, updated_at DESC);

CREATE TABLE chat_messages (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    chat_id    uuid NOT NULL REFERENCES chats ON DELETE CASCADE,
    role       text NOT NULL CHECK (role IN ('user', 'assistant')),
    content    text NOT NULL DEFAULT '',
    -- The rest is for answers. One is saved as pending before the model is asked.
    model      text,
    status     text NOT NULL DEFAULT 'done' CHECK (status IN ('pending', 'done', 'failed')),
    error      text,
    charged    bigint,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_messages_chat ON chat_messages (chat_id, id);
CREATE UNIQUE INDEX chat_messages_pending ON chat_messages (chat_id) WHERE status = 'pending';
