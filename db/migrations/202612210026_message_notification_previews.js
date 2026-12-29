export const up = async (client) => {
  await client.query(`
    ALTER TABLE users
      ALTER COLUMN notification_preferences
      SET DEFAULT '{"chat_requests": true, "mentions_tags": true, "comments": true, "likes": true, "message_previews": false}'::jsonb;

    UPDATE users
    SET notification_preferences = jsonb_set(
      COALESCE(notification_preferences, '{}'::jsonb),
      '{message_previews}',
      'false'::jsonb,
      true
    )
    WHERE NOT (COALESCE(notification_preferences, '{}'::jsonb) ? 'message_previews');
  `)
}
