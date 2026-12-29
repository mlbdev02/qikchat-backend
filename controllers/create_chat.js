import { pool } from '../db/db.js';
import { insertPendingChatEvents } from '../services/chatEvents.js';

export const createPrivateChat = async (userId1, userId2, requestedId) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize creation for this pair, including concurrent requests from different devices.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [[userId1, userId2].sort().join(':')]);
    const { rows: blocked } = await client.query(`
      SELECT user_id AS blocker_id, blocked_user_id AS blocked_id FROM blocked_users
      WHERE (user_id = $1 AND blocked_user_id = $2)
         OR (user_id = $2 AND blocked_user_id = $1)
      LIMIT 1
    `, [userId1, userId2]);
    if (blocked[0]) {
      const error = new Error('This chat is unavailable.');
      error.code = 'USER_BLOCKED';
      error.blockerId = String(blocked[0].blocker_id);
      error.blockedId = String(blocked[0].blocked_id);
      throw error;
    }
    const { rows: existing } = await client.query(`
      SELECT c.id FROM chats c
      JOIN chat_members cm1 ON cm1.chat_id = c.id AND cm1.user_id = $1
      JOIN chat_members cm2 ON cm2.chat_id = c.id AND cm2.user_id = $2
      WHERE c.type = 'private'
        AND (SELECT COUNT(DISTINCT member.user_id) FROM chat_members member WHERE member.chat_id = c.id) = 2
      LIMIT 1
    `, [userId1, userId2]);
    if (existing.length) {
      await client.query('COMMIT');
      return { chatId: existing[0].id, alreadyExists: true };
    }
    const { rows } = await client.query(`INSERT INTO chats (id, type, created_at) VALUES (COALESCE($1::uuid, gen_random_uuid()), 'private', NOW()) RETURNING id`, [requestedId || null]);
    const chatId = rows[0].id;
    await client.query(`INSERT INTO chat_members (chat_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')`, [chatId, userId1, userId2]);
    await client.query(`
      INSERT INTO user_friends (user_id, friend_id)
      VALUES ($1, $2), ($2, $1)
      ON CONFLICT (user_id, friend_id) DO NOTHING
    `, [userId1, userId2]);
    await client.query('COMMIT');
    return { chatId, alreadyExists: false };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

export const createGroupChat = async (ownerId, name, avatar, memberIds = []) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const uniqueMemberIds = [...new Set(memberIds.filter((id) => id && id !== ownerId))];
    const { rows: validUsers } = await client.query(
      `SELECT id FROM users WHERE id = ANY($1::uuid[]) AND acc_status = 'active'`,
      [uniqueMemberIds]
    );
    if (validUsers.length !== uniqueMemberIds.length) throw new Error('One or more group members are invalid');

    const { rows } = await client.query(`
      INSERT INTO chats (type, name, avatar, created_at)
      VALUES ('group', $1, $2, NOW())
      RETURNING id
    `, [name, avatar]);
    const chatId = rows[0].id;
    
    await client.query(`INSERT INTO chat_members (chat_id, user_id, role) VALUES ($1, $2, 'owner')`, [chatId, ownerId]);
    if (uniqueMemberIds.length) {
      const values = uniqueMemberIds.map((_, i) => `($1, $${i + 2}, 'member')`).join(',');
      await client.query(`INSERT INTO chat_members (chat_id, user_id, role) VALUES ${values}`, [chatId, ...uniqueMemberIds]);
    }
    const recipients = [...new Set([String(ownerId), ...uniqueMemberIds.map(String)])];
    await insertPendingChatEvents(client, recipients.map((recipientId) => ({
      recipientId,
      eventName: 'group:created',
      payload: { chatId: String(chatId), actor_id: String(ownerId) },
    })));
    await client.query('COMMIT');
    const deliverPendingEvents = globalThis.__qikchatDeliverPendingEvents;
    if (typeof deliverPendingEvents === 'function') {
      for (const recipientId of recipients) void deliverPendingEvents(recipientId);
    }
    return chatId;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};
