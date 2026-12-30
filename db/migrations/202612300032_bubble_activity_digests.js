export const up = async (client) => {
  await client.query(`
    ALTER TABLE user_notifications
      ADD COLUMN IF NOT EXISTS activity_count INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE bubble_push_jobs
      ADD COLUMN IF NOT EXISTS activity_count INTEGER NOT NULL DEFAULT 1;

    WITH ranked AS (
      SELECT id,
             ROW_NUMBER() OVER (
               PARTITION BY recipient_id, bubble_id
               ORDER BY created_at DESC, id DESC
             ) AS row_number
      FROM user_notifications
      WHERE type = 'bubble_activity' AND bubble_id IS NOT NULL
    )
    DELETE FROM user_notifications notification
    USING ranked
    WHERE notification.id = ranked.id AND ranked.row_number > 1;

    UPDATE user_notifications notification
    SET post_id = NULL,
        actor_id = NULL,
        activity_count = 1,
        title = bubble.name,
        body = 'You have new activities in ' || bubble.name || '.'
    FROM bubbles bubble
    WHERE notification.type = 'bubble_activity'
      AND notification.bubble_id = bubble.id;

    CREATE UNIQUE INDEX IF NOT EXISTS user_notifications_bubble_activity_unique_idx
      ON user_notifications (recipient_id, bubble_id)
      WHERE type = 'bubble_activity' AND bubble_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS bubble_activity_digest_jobs (
      bubble_id UUID PRIMARY KEY REFERENCES bubbles(id) ON DELETE CASCADE,
      latest_post_id UUID NOT NULL REFERENCES bubble_posts(id) ON DELETE CASCADE,
      window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      activity_count INTEGER NOT NULL DEFAULT 1 CHECK (activity_count > 0),
      available_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '5 minutes'),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS bubble_activity_digest_jobs_pending_idx
      ON bubble_activity_digest_jobs (available_at, created_at);
  `);
};
