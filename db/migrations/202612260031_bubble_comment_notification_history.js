export const up = async (client) => {
  await client.query(`
    ALTER TABLE user_notifications
      DROP CONSTRAINT IF EXISTS user_notifications_recipient_id_type_post_id_key;

    CREATE UNIQUE INDEX IF NOT EXISTS user_notifications_post_event_unique_idx
      ON user_notifications (recipient_id, type, post_id)
      WHERE type <> 'bubble_comment';

    CREATE UNIQUE INDEX IF NOT EXISTS user_notifications_comment_reply_unique_idx
      ON user_notifications (recipient_id, type, reply_id)
      WHERE type = 'bubble_comment' AND reply_id IS NOT NULL;

    CREATE UNIQUE INDEX IF NOT EXISTS user_notifications_comment_without_reply_unique_idx
      ON user_notifications (recipient_id, type, post_id)
      WHERE type = 'bubble_comment' AND reply_id IS NULL;
  `);
};
