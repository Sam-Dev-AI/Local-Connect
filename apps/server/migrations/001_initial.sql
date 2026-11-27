CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE TABLE devices (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    is_owner boolean NOT NULL DEFAULT false,
    paired_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
);
CREATE TABLE sessions (
    token_hash bytea PRIMARY KEY,
    device_id uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE TABLE pairings (
    token_hash bytea PRIMARY KEY,
    expires_at timestamptz NOT NULL
);
CREATE TABLE messages (
    id uuid PRIMARY KEY,
    device_id uuid NOT NULL REFERENCES devices(id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    body text NOT NULL DEFAULT '',
    deleted_at timestamptz,
    search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple', body)) STORED
);
CREATE INDEX messages_timeline ON messages (created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX messages_search ON messages USING gin (search_vector) WHERE deleted_at IS NULL;
CREATE INDEX messages_trash ON messages (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE TABLE attachments (
    id uuid PRIMARY KEY,
    message_id uuid NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
    filename text NOT NULL,
    size bigint NOT NULL CHECK (size >= 0),
    mime text NOT NULL,
    kind text NOT NULL,
    sha256 text NOT NULL,
    has_preview boolean NOT NULL DEFAULT false
);
CREATE INDEX attachments_filename ON attachments USING gin (filename gin_trgm_ops);
CREATE TABLE changes (
    seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    message_id uuid NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now()
);
