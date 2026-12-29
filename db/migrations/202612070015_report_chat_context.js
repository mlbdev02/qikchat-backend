export const up = async (client) => {
  await client.query(`
    ALTER TABLE user_reports
      ADD COLUMN IF NOT EXISTS chat_id UUID REFERENCES chats(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS user_reports_chat_context_idx
      ON user_reports (chat_id)
      WHERE chat_id IS NOT NULL;
  `);
};
