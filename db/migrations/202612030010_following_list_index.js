export const up = async (client) => {
  await client.query(`
    CREATE INDEX IF NOT EXISTS user_follows_follower_created_idx
      ON user_follows (follower_id, created_at DESC, followed_id DESC);
  `);
};
