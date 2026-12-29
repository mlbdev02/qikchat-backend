export const up = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS bubble_post_reply_likes (
      reply_id UUID NOT NULL REFERENCES bubble_post_replies(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (reply_id, user_id)
    );

    CREATE INDEX IF NOT EXISTS bubble_post_reply_likes_user_idx
      ON bubble_post_reply_likes (user_id, reply_id);
  `);
};
