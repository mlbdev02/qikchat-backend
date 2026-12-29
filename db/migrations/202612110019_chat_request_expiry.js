export const up = async (client) => {
  await client.query(`
    ALTER TABLE chat_requests
      ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '14 days');

    UPDATE chat_requests
    SET expires_at = COALESCE(created_at, NOW()) + INTERVAL '14 days';

    DELETE FROM chat_requests WHERE expires_at <= NOW();

    CREATE INDEX IF NOT EXISTS chat_requests_expiry_idx
      ON chat_requests (expires_at);
  `);
};
