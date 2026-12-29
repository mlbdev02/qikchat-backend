export const up = async (client) => {
  await client.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS block_unknown_profile_visits_from_posts BOOLEAN NOT NULL DEFAULT false;

    CREATE INDEX IF NOT EXISTS bubble_posts_crossfeed_idx
      ON bubble_posts (created_at DESC, id DESC)
      WHERE deleted_at IS NULL;
  `);
};
