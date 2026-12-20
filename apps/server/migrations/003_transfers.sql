ALTER TABLE messages ADD COLUMN recipient_id uuid REFERENCES devices(id),
    ADD COLUMN batch_id uuid,
    ADD COLUMN delivered_at timestamptz;
ALTER TABLE attachments ADD COLUMN preview_pending boolean NOT NULL DEFAULT false;
CREATE INDEX pending_previews ON attachments (id) WHERE preview_pending;
CREATE INDEX messages_batch ON messages (batch_id) WHERE batch_id IS NOT NULL;

CREATE TABLE transfer_preferences (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    default_phone uuid REFERENCES devices(id)
);

CREATE TABLE transfers (
    id uuid PRIMARY KEY,
    sender_id uuid NOT NULL REFERENCES devices(id),
    recipient_id uuid REFERENCES devices(id),
    batch_id uuid,
    filename text NOT NULL,
    size bigint NOT NULL CHECK (size >= 0),
    uploaded bigint NOT NULL DEFAULT 0 CHECK (uploaded BETWEEN 0 AND size),
    state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'complete', 'cancelled')),
    updated_at timestamptz NOT NULL DEFAULT now()
);
