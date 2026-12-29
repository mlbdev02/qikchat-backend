export const up = async (client) => {
  await client.query(`
    CREATE INDEX IF NOT EXISTS push_tokens_user_device_idx
      ON push_tokens (user_id, device_id);
    ALTER TABLE bubble_push_jobs
      ADD COLUMN IF NOT EXISTS notification_id UUID REFERENCES user_notifications(id) ON DELETE CASCADE;
    UPDATE bubble_push_jobs job
    SET notification_id = notification.id
    FROM user_notifications notification
    WHERE job.notification_id IS NULL
      AND notification.recipient_id = job.recipient_id
      AND notification.type = 'bubble_activity'
      AND notification.post_id = job.post_id;

    CREATE TABLE IF NOT EXISTS user_notification_push_jobs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      notification_id UUID NOT NULL UNIQUE REFERENCES user_notifications(id) ON DELETE CASCADE,
      recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK (type IN ('bubble_mention', 'bubble_comment')),
      bubble_id UUID NOT NULL REFERENCES bubbles(id) ON DELETE CASCADE,
      post_id UUID NOT NULL REFERENCES bubble_posts(id) ON DELETE CASCADE,
      reply_id UUID REFERENCES bubble_post_replies(id) ON DELETE CASCADE,
      bubble_name TEXT NOT NULL,
      author_name TEXT NOT NULL,
      context TEXT NOT NULL DEFAULT 'post',
      is_reply BOOLEAN NOT NULL DEFAULT false,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      locked_at TIMESTAMPTZ,
      sent_at TIMESTAMPTZ,
      dead_at TIMESTAMPTZ,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS user_notification_push_jobs_pending_idx
      ON user_notification_push_jobs (available_at, created_at)
      WHERE sent_at IS NULL AND dead_at IS NULL;
  `);
};
