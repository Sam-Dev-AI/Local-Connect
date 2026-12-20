CREATE TABLE IF NOT EXISTS host_identity (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    server_id uuid NOT NULL,
    discovery_secret_hash bytea NOT NULL,
    discovery_secret_enc bytea NOT NULL,
    lan_origin text,
    remote_origin text,
    tailscale_hostname text,
    updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE sessions
    ADD COLUMN IF NOT EXISTS auth_kind text NOT NULL DEFAULT 'cookie' CHECK (auth_kind IN ('cookie', 'bearer')),
    ADD COLUMN IF NOT EXISTS last_seen_at timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN IF NOT EXISTS last_route text CHECK (last_route IN ('lan', 'remote', 'local'));

ALTER TABLE devices
    ADD COLUMN IF NOT EXISTS last_seen_at timestamptz,
    ADD COLUMN IF NOT EXISTS is_trusted_permanent boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS auth_rate_limits (
    bucket text PRIMARY KEY,
    attempts integer NOT NULL DEFAULT 0,
    window_started_at timestamptz NOT NULL DEFAULT now(),
    blocked_until timestamptz
);
