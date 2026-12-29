export const up = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS bubble_post_hides (
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      post_id UUID NOT NULL REFERENCES bubble_posts(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, post_id)
    );
    CREATE INDEX IF NOT EXISTS bubble_post_hides_post_idx
      ON bubble_post_hides (post_id);
  `);
};
