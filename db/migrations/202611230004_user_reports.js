export const up = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS user_reports (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      reporter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reported_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reason TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS user_reports_queue_idx
      ON user_reports (created_at DESC)
      WHERE reported_user_id IS NOT NULL;
  `);
};
