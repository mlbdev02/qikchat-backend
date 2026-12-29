export const up = async (client) => {
  await client.query(`
    ALTER TABLE abuse_reports
      ADD COLUMN IF NOT EXISTS message_snapshot JSONB;
  `);
};
