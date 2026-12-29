export const up = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS bubble_user_sanctions (
      bubble_id UUID NOT NULL REFERENCES bubbles(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      action TEXT NOT NULL CHECK (action IN ('suspended', 'banned')),
      expires_at TIMESTAMPTZ,
      previous_role TEXT CHECK (previous_role IN ('admin', 'moderator', 'member')),
      created_by UUID REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (bubble_id, user_id),
      CHECK (
        (action = 'suspended' AND expires_at IS NOT NULL)
        OR (action = 'banned' AND expires_at IS NULL)
      )
    );
    CREATE INDEX IF NOT EXISTS bubble_user_sanctions_user_idx
      ON bubble_user_sanctions (user_id, bubble_id);
  `);
};
