export const up = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS app_version_settings (
      id SMALLINT PRIMARY KEY CHECK (id = 1),
      latest_version TEXT NOT NULL CHECK (latest_version ~ '^[0-9]+\\.[0-9]+\\.[0-9]+$'),
      update_url TEXT NOT NULL,
      update_message TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
};
