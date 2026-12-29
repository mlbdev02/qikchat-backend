export const up = async (client) => {
  await client.query(`
    ALTER TABLE push_tokens
      ADD COLUMN IF NOT EXISTS token_kind TEXT NOT NULL DEFAULT 'standard';
    ALTER TABLE push_tokens
      ADD COLUMN IF NOT EXISTS call_enabled BOOLEAN NOT NULL DEFAULT false;
    UPDATE push_tokens SET token_kind = 'standard' WHERE token_kind IS NULL;
    CREATE INDEX IF NOT EXISTS push_tokens_call_delivery_idx
      ON push_tokens (user_id, device_id, platform, token_kind, call_enabled);
  `);
};
