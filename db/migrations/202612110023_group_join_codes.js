export const up = async (client) => {
  await client.query(`
    ALTER TABLE group_invite_links
      ADD COLUMN IF NOT EXISTS join_code TEXT,
      ADD COLUMN IF NOT EXISTS max_uses INTEGER,
      ADD COLUMN IF NOT EXISTS use_count INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE group_invite_links
      DROP CONSTRAINT IF EXISTS group_invite_links_max_uses_check;
    ALTER TABLE group_invite_links
      ADD CONSTRAINT group_invite_links_max_uses_check
      CHECK (max_uses IS NULL OR max_uses > 0);
    ALTER TABLE group_invite_links
      DROP CONSTRAINT IF EXISTS group_invite_links_use_count_check;
    ALTER TABLE group_invite_links
      ADD CONSTRAINT group_invite_links_use_count_check
      CHECK (use_count >= 0);
    CREATE UNIQUE INDEX IF NOT EXISTS group_invite_links_join_code_unique
      ON group_invite_links (LOWER(join_code)) WHERE join_code IS NOT NULL;
  `);
};
