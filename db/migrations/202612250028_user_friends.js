export const up = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS user_friends (
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      friend_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, friend_id),
      CHECK (user_id <> friend_id)
    );
    CREATE INDEX IF NOT EXISTS user_friends_friend_idx
      ON user_friends(friend_id, created_at DESC);

    INSERT INTO user_friends (user_id, friend_id, created_at)
    SELECT relationship.user_id, relationship.friend_id, relationship.created_at
    FROM (
      SELECT DISTINCT ON (LEAST(first_member.user_id, second_member.user_id), GREATEST(first_member.user_id, second_member.user_id))
        first_member.user_id AS user_id,
        second_member.user_id AS friend_id,
        chat.created_at
      FROM chats chat
      JOIN chat_members first_member ON first_member.chat_id = chat.id
      JOIN chat_members second_member ON second_member.chat_id = chat.id AND second_member.user_id <> first_member.user_id
      WHERE chat.type = 'private'
        AND chat.destructed_at IS NULL
        AND (SELECT COUNT(DISTINCT member.user_id) FROM chat_members member WHERE member.chat_id = chat.id) = 2
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users blocked
          WHERE (blocked.user_id = first_member.user_id AND blocked.blocked_user_id = second_member.user_id)
             OR (blocked.user_id = second_member.user_id AND blocked.blocked_user_id = first_member.user_id)
        )
      ORDER BY LEAST(first_member.user_id, second_member.user_id),
               GREATEST(first_member.user_id, second_member.user_id),
               chat.created_at ASC
    ) relationship
    WHERE NOT EXISTS (
      SELECT 1 FROM user_friends AS existing
      WHERE existing.user_id = relationship.user_id
        AND existing.friend_id = relationship.friend_id
    );

    INSERT INTO user_friends (user_id, friend_id, created_at)
    SELECT existing.friend_id, existing.user_id, existing.created_at
    FROM user_friends AS existing
    WHERE NOT EXISTS (
      SELECT 1 FROM user_friends AS reciprocal
      WHERE reciprocal.user_id = existing.friend_id
        AND reciprocal.friend_id = existing.user_id
    );
  `);
};
