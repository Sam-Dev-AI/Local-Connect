ALTER TABLE devices
    ADD COLUMN IF NOT EXISTS pc_control_pin_hash text;

ALTER TABLE sessions
    ADD COLUMN IF NOT EXISTS pc_pin_unlocked_until timestamptz;

CREATE TABLE IF NOT EXISTS pc_control_settings (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    enabled_files boolean NOT NULL DEFAULT true,
    enabled_apps boolean NOT NULL DEFAULT true,
    enabled_power boolean NOT NULL DEFAULT true,
    enabled_media_stream boolean NOT NULL DEFAULT true,
    enabled_live_screen boolean NOT NULL DEFAULT true,
    enabled_screen_audio boolean NOT NULL DEFAULT false,
    allowed_drives jsonb NOT NULL DEFAULT '[]'::jsonb,
    require_mobile_pin boolean NOT NULL DEFAULT false,
    pin_hash text,
    updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO pc_control_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS pinned_apps (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    exe_path text NOT NULL,
    args text NOT NULL DEFAULT '',
    sort_order integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pc_control_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    device_id uuid REFERENCES devices(id) ON DELETE SET NULL,
    route text NOT NULL,
    action text NOT NULL,
    target text NOT NULL DEFAULT '',
    ok boolean NOT NULL,
    detail text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pc_control_audit_created ON pc_control_audit (created_at DESC);

CREATE TABLE IF NOT EXISTS pc_control_sessions (
    id uuid PRIMARY KEY,
    device_id uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    session_token_hash bytea REFERENCES sessions(token_hash) ON DELETE SET NULL,
    mode text NOT NULL CHECK (mode IN ('quick_explore', 'live_screen')),
    route text NOT NULL CHECK (route IN ('lan', 'remote', 'local')),
    connected_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    ended_at timestamptz
);

CREATE INDEX IF NOT EXISTS pc_control_sessions_active
    ON pc_control_sessions (device_id, ended_at)
    WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS pc_stream_tickets (
    token_hash bytea PRIMARY KEY,
    device_id uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    session_token_hash bytea NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
    file_path text NOT NULL,
    expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS pc_stream_tickets_expires ON pc_stream_tickets (expires_at);
