CREATE TABLE IF NOT EXISTS threads (
    id uuid PRIMARY KEY,
    name text NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 60),
    is_default boolean NOT NULL DEFAULT false,
    sort_order integer NOT NULL DEFAULT 10,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
);

INSERT INTO threads (id, name, is_default, sort_order)
VALUES ('00000000-0000-0000-0000-000000000001', 'Temp', true, 0)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE messages
    ADD COLUMN IF NOT EXISTS thread_id uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES threads(id);

ALTER TABLE transfers
    ADD COLUMN IF NOT EXISTS thread_id uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES threads(id);

CREATE INDEX IF NOT EXISTS messages_thread_history_idx
    ON messages (thread_id, deleted_at, created_at DESC, id DESC);
