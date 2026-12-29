export const up = async (client) => {
  await client.query(`
    ALTER TABLE chat_devices
      ADD COLUMN IF NOT EXISTS is_foreground BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS foreground_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

    ALTER TABLE bubble_push_jobs
      ADD COLUMN IF NOT EXISTS pending_tokens TEXT[];
    ALTER TABLE user_notification_push_jobs
      ADD COLUMN IF NOT EXISTS pending_tokens TEXT[];

    CREATE TABLE IF NOT EXISTS push_delivery_jobs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      dedupe_key TEXT NOT NULL,
      recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_id INTEGER,
      token TEXT NOT NULL,
      platform TEXT NOT NULL CHECK (platform IN ('android', 'ios')),
      type TEXT NOT NULL CHECK (type IN ('message', 'chat_request')),
      payload JSONB NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      locked_at TIMESTAMPTZ,
      sent_at TIMESTAMPTZ,
      dead_at TIMESTAMPTZ,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (dedupe_key, token)
    );
    CREATE INDEX IF NOT EXISTS push_delivery_jobs_pending_idx
      ON push_delivery_jobs (available_at, created_at)
      WHERE sent_at IS NULL AND dead_at IS NULL;
  `);
};
