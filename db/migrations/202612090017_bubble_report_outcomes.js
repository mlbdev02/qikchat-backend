export const up = async (client) => {
  await client.query(`
    ALTER TABLE bubble_post_reports
      ADD COLUMN IF NOT EXISTS review_outcome TEXT NOT NULL DEFAULT '';

    ALTER TABLE bubble_post_reports
      DROP CONSTRAINT IF EXISTS bubble_post_reports_review_outcome_check;
    ALTER TABLE bubble_post_reports
      ADD CONSTRAINT bubble_post_reports_review_outcome_check
      CHECK (review_outcome IN ('', 'author_warned', 'post_removed', 'activity_restricted', 'member_banned', 'no_violation', 'duplicate'));
  `);
};
