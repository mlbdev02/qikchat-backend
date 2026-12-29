export const up = async (client) => {
  await client.query(`
    ALTER TABLE user_notification_push_jobs
      DROP CONSTRAINT IF EXISTS user_notification_push_jobs_type_check;
    ALTER TABLE user_notification_push_jobs
      ADD CONSTRAINT user_notification_push_jobs_type_check
      CHECK (type IN ('bubble_mention', 'bubble_comment', 'bubble_like'));
    ALTER TABLE user_notification_push_jobs
      ADD COLUMN IF NOT EXISTS like_count INTEGER;

    CREATE TABLE IF NOT EXISTS bubble_post_like_milestones (
      post_id UUID NOT NULL REFERENCES bubble_posts(id) ON DELETE CASCADE,
      like_count INTEGER NOT NULL CHECK (like_count > 0 AND like_count % 5 = 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (post_id, like_count)
    );

    UPDATE users
    SET notification_preferences = jsonb_set(
      notification_preferences,
      '{likes}',
      COALESCE(notification_preferences->'likes', 'true'::jsonb),
      true
    );
  `);
};
