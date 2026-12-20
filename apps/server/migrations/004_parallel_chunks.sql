CREATE TABLE IF NOT EXISTS transfer_chunks (
    transfer_id uuid NOT NULL REFERENCES transfers(id) ON DELETE CASCADE,
    chunk_offset bigint NOT NULL,
    chunk_length bigint NOT NULL,
    PRIMARY KEY (transfer_id, chunk_offset)
);
