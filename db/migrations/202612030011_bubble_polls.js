export const up = async (client) => {
  await client.query(`
    ALTER TABLE bubble_posts
      ADD COLUMN IF NOT EXISTS post_type TEXT NOT NULL DEFAULT 'standard',
      ADD COLUMN IF NOT EXISTS poll_data JSONB,
      ADD COLUMN IF NOT EXISTS poll_ended_reason TEXT;

    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'bubble_posts_post_type_check'
      ) THEN
        ALTER TABLE bubble_posts
          ADD CONSTRAINT bubble_posts_post_type_check CHECK (post_type IN ('standard', 'poll'));
      END IF;
    END $$;

    CREATE TABLE IF NOT EXISTS bubble_post_polls (
      post_id UUID PRIMARY KEY REFERENCES bubble_posts(id) ON DELETE CASCADE,
      option_count SMALLINT NOT NULL CHECK (option_count BETWEEN 2 AND 8),
      allow_multiple_options BOOLEAN NOT NULL DEFAULT false,
      anonymous_voting BOOLEAN NOT NULL DEFAULT false,
      expires_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS bubble_post_polls_activity_idx
      ON bubble_post_polls (updated_at);
    CREATE INDEX IF NOT EXISTS bubble_post_polls_expiry_idx
      ON bubble_post_polls (expires_at) WHERE expires_at IS NOT NULL;

    CREATE TABLE IF NOT EXISTS bubble_post_poll_votes (
      post_id UUID NOT NULL REFERENCES bubble_post_polls(post_id) ON DELETE CASCADE,
      voter_key TEXT NOT NULL,
      voter_id UUID REFERENCES users(id) ON DELETE CASCADE,
      option_indices SMALLINT[] NOT NULL CHECK (cardinality(option_indices) BETWEEN 1 AND 8),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (post_id, voter_key)
    );
  `);
};
