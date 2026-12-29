export const up = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS app_news (
      id SMALLINT PRIMARY KEY CHECK (id = 1),
      news_data JSONB NOT NULL CHECK (jsonb_typeof(news_data) = 'object'),
      published BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
};
