export const up = async (client) => {
  await client.query(`
    ALTER TABLE user_notifications
      ADD COLUMN IF NOT EXISTS reply_id UUID REFERENCES bubble_post_replies(id) ON DELETE SET NULL;
  `);
};
