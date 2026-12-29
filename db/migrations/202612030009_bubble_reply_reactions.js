export const up = async (client) => {
  await client.query(`
    ALTER TABLE bubble_post_reply_likes
      ADD COLUMN IF NOT EXISTS reaction TEXT NOT NULL DEFAULT '❤️';

    CREATE INDEX IF NOT EXISTS bubble_post_reply_reactions_count_idx
      ON bubble_post_reply_likes (reply_id, reaction);
  `);
};
