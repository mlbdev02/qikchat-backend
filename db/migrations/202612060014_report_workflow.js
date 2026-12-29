export const up = async (client) => {
  await client.query(`
    ALTER TABLE user_reports
      ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open';
    ALTER TABLE user_reports
      ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
    ALTER TABLE user_reports
      ADD COLUMN IF NOT EXISTS reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL;
    ALTER TABLE user_reports
      ADD COLUMN IF NOT EXISTS review_note TEXT NOT NULL DEFAULT '';

    ALTER TABLE abuse_reports
      ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
    ALTER TABLE abuse_reports
      ADD COLUMN IF NOT EXISTS reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL;
    ALTER TABLE abuse_reports
      ADD COLUMN IF NOT EXISTS review_note TEXT NOT NULL DEFAULT '';

    ALTER TABLE bubble_reports
      ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
    ALTER TABLE bubble_reports
      ADD COLUMN IF NOT EXISTS reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL;
    ALTER TABLE bubble_reports
      ADD COLUMN IF NOT EXISTS review_note TEXT NOT NULL DEFAULT '';

    ALTER TABLE bubble_post_reports
      ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
    ALTER TABLE bubble_post_reports
      ADD COLUMN IF NOT EXISTS reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL;
    ALTER TABLE bubble_post_reports
      ADD COLUMN IF NOT EXISTS review_note TEXT NOT NULL DEFAULT '';
    UPDATE user_reports SET status = 'open' WHERE status IS NULL OR status NOT IN ('open', 'reviewing', 'resolved', 'dismissed');
    UPDATE abuse_reports SET status = 'open' WHERE status IS NULL OR status NOT IN ('open', 'reviewing', 'resolved', 'dismissed');
    UPDATE bubble_reports SET status = 'open' WHERE status IS NULL OR status NOT IN ('open', 'reviewing', 'resolved', 'dismissed');
    UPDATE bubble_post_reports SET status = 'open' WHERE status IS NULL OR status NOT IN ('open', 'reviewing', 'resolved', 'dismissed');

    CREATE INDEX IF NOT EXISTS user_reports_status_queue_idx ON user_reports (status, created_at DESC);
    CREATE INDEX IF NOT EXISTS abuse_reports_status_queue_idx ON abuse_reports (status, created_at DESC);
    CREATE INDEX IF NOT EXISTS bubble_reports_status_queue_idx ON bubble_reports (status, created_at DESC);
  `);
};
