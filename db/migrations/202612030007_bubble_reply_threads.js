export const up = async (client) => {
  await client.query(`
    ALTER TABLE bubble_post_replies
      ADD COLUMN IF NOT EXISTS parent_reply_id UUID REFERENCES bubble_post_replies(id) ON DELETE CASCADE,
      ADD COLUMN IF NOT EXISTS thread_root_id UUID REFERENCES bubble_post_replies(id) ON DELETE CASCADE;

    ALTER TABLE bubble_post_replies DROP CONSTRAINT IF EXISTS bubble_post_replies_thread_shape_check;
    ALTER TABLE bubble_post_replies ADD CONSTRAINT bubble_post_replies_thread_shape_check
      CHECK (
        (parent_reply_id IS NULL AND thread_root_id IS NULL)
        OR (parent_reply_id IS NOT NULL AND thread_root_id IS NOT NULL)
      );

    CREATE INDEX IF NOT EXISTS bubble_post_replies_thread_page_idx
      ON bubble_post_replies (thread_root_id, created_at, id)
      WHERE thread_root_id IS NOT NULL AND deleted_at IS NULL;
  `);
};
