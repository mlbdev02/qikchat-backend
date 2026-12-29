export const up = async (client) => {
  await client.query(`
    ALTER TABLE bubble_posts
      ALTER COLUMN expires_at SET DEFAULT (NOW() + INTERVAL '7 days');
  `);
};
