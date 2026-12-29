export const up = async (client) => {
  await client.query(`
    ALTER TABLE group_permissions
      ADD COLUMN IF NOT EXISTS join_code_max_uses INTEGER;
    ALTER TABLE group_permissions
      DROP CONSTRAINT IF EXISTS group_permissions_join_code_max_uses_check;
    ALTER TABLE group_permissions
      ADD CONSTRAINT group_permissions_join_code_max_uses_check
      CHECK (join_code_max_uses IS NULL OR join_code_max_uses = 1);
  `);
};
