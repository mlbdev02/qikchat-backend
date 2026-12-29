export const up = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      refresh_token_hash TEXT NOT NULL UNIQUE,
      legacy_token_hash TEXT UNIQUE,
      device_name TEXT NOT NULL DEFAULT 'Unknown device',
      auth_method TEXT NOT NULL DEFAULT 'password',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS auth_sessions_user_active_idx
      ON auth_sessions (user_id, expires_at DESC)
      WHERE revoked_at IS NULL;
  `);
};
