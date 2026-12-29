export const up = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS bubble_post_replies (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      post_id UUID NOT NULL REFERENCES bubble_posts(id) ON DELETE CASCADE,
      author_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reply_type TEXT NOT NULL CHECK (reply_type IN ('text', 'photo', 'sticker', 'gif')),
      body_text TEXT NOT NULL DEFAULT '' CHECK (char_length(body_text) <= 1000),
      attachment JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      deleted_at TIMESTAMPTZ,
      CHECK (
        (reply_type = 'text' AND attachment IS NULL)
        OR (reply_type IN ('photo', 'sticker', 'gif') AND attachment IS NOT NULL)
      ),
      CHECK (char_length(btrim(body_text)) > 0 OR attachment IS NOT NULL)
    );

    CREATE INDEX IF NOT EXISTS bubble_post_replies_feed_idx
      ON bubble_post_replies (post_id, created_at, id)
      WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS bubble_post_reactions_page_idx
      ON bubble_post_reactions (post_id, created_at DESC, user_id DESC);

    CREATE TABLE IF NOT EXISTS bubble_push_jobs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      bubble_id UUID NOT NULL REFERENCES bubbles(id) ON DELETE CASCADE,
      post_id UUID NOT NULL REFERENCES bubble_posts(id) ON DELETE CASCADE,
      bubble_name TEXT NOT NULL,
      author_name TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      locked_at TIMESTAMPTZ,
      sent_at TIMESTAMPTZ,
      dead_at TIMESTAMPTZ,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (recipient_id, post_id)
    );
    CREATE INDEX IF NOT EXISTS bubble_push_jobs_pending_idx
      ON bubble_push_jobs (available_at, created_at)
      WHERE sent_at IS NULL AND dead_at IS NULL;
  `);
};
