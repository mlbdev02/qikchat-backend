import Router from 'express'
import { pool } from '../../db/db.js'
import VerifToken from '../../security/VerifJwt.js'
import { insertPendingChatEvents } from '../../services/chatEvents.js'

const router = Router()
const getAuthenticatedUserId = (user) => typeof user === 'string'
  ? user
  : user?.id || user?.user_id || user?.sub

router.get('/api/chat/messages/pending', VerifToken, async (req, res) => {
  const userId = getAuthenticatedUserId(req.user)
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 100, 1), 100)
  const requestedDeviceId = Number(req.query.deviceId)
  const deviceId = Number.isSafeInteger(requestedDeviceId) && requestedDeviceId > 0 && requestedDeviceId <= 2_147_483_647 ? requestedDeviceId : 1
  let client
  let stage = 'connect to the database'
  try {
    client = await pool.connect()
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    stage = 'read pending message queue'
    const { rows: messages } = await client.query(`
      SELECT pending_message.*
      FROM pending_messages pending_message
      WHERE pending_message.touser = $1::text
        AND COALESCE(pending_message.recipient_device_id, 1) = $3
        AND pending_message.queued_at >= NOW() - INTERVAL '14 days'
        AND (
          COALESCE(pending_message.room_type, 'private') NOT IN ('group', 'groupe')
          OR EXISTS (
            SELECT 1
            FROM chats chat
            JOIN chat_members member ON member.chat_id = chat.id AND member.user_id = $1::uuid
            WHERE chat.id::text = pending_message.chat_id AND chat.type = 'group'
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users blocked_user
          WHERE (blocked_user.user_id = $1::uuid AND blocked_user.blocked_user_id::text = pending_message.sender_id)
             OR (blocked_user.blocked_user_id = $1::uuid AND blocked_user.user_id::text = pending_message.sender_id)
        )
      ORDER BY pending_message.queued_at ASC, pending_message.id ASC,
        COALESCE(pending_message.recipient_device_id, -1) ASC
      LIMIT $2
    `, [userId, limit, deviceId])

    const groupIds = [...new Set(messages
      .filter((message) => message.room_type === 'group' || message.room_type === 'groupe')
      .map((message) => String(message.chat_id)))]
    const groups = new Map()
    if (groupIds.length) {
      stage = 'read pending message group details'
      const { rows } = await client.query(`
        SELECT chat.id AS chat_id, chat.name, chat.avatar
        FROM chats chat
        JOIN chat_members current_member
          ON current_member.chat_id = chat.id AND current_member.user_id = $2
        WHERE chat.id::text = ANY($1::text[]) AND chat.type = 'group'
      `, [groupIds, userId])
      for (const group of rows) groups.set(String(group.chat_id), group)
    }

    await client.query('COMMIT')
    const deliverPendingEvents = globalThis.__qikchatDeliverPendingEvents
    if (typeof deliverPendingEvents === 'function') void deliverPendingEvents(String(userId), deviceId)
    return res.json({
      ok: true,
      messages: messages.flatMap((message) => {
        if (message.room_type !== 'group' && message.room_type !== 'groupe') return [message]
        const group = groups.get(String(message.chat_id))
        return group
          ? [{ ...message, room_type: 'group', group_name: group.name, group_avatar: group.avatar }]
          : []
      }),
    })
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => undefined)
    console.error('Could not fetch pending chat messages:', {
      stage,
      code: error?.code,
      message: error?.message || String(error),
    })
    return res.status(500).json({ ok: false, msg: 'Could not fetch pending chat messages.' })
  } finally {
    client?.release()
  }
})

router.post('/api/chat/messages/ack', VerifToken, async (req, res) => {
  const userId = getAuthenticatedUserId(req.user)
  const messageIds = req.body?.messageIds
  const requestedDeviceId = Number(req.body?.deviceId)
  const deviceId = Number.isSafeInteger(requestedDeviceId) && requestedDeviceId > 0 && requestedDeviceId <= 2_147_483_647 ? requestedDeviceId : 1
  if (!Array.isArray(messageIds) || !messageIds.length || messageIds.length > 100
    || messageIds.some((id) => typeof id !== 'string' || id.length > 256)) {
    return res.status(400).json({ ok: false, msg: 'Provide up to 100 valid message IDs.' })
  }

  const client = await pool.connect()
  const statusEvents = []
  const statusEventsToQueue = []
  try {
    await client.query('BEGIN')
    const { rows: removedMessages } = await client.query(`
      DELETE FROM pending_messages pending_message
      WHERE pending_message.touser = $1::text
        AND pending_message.id = ANY($2::text[])
        AND COALESCE(pending_message.recipient_device_id, 1) = $3
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users blocked_user
          WHERE (blocked_user.user_id = $1::uuid AND blocked_user.blocked_user_id::text = pending_message.sender_id)
             OR (blocked_user.blocked_user_id = $1::uuid AND blocked_user.user_id::text = pending_message.sender_id)
        )
      RETURNING pending_message.id, pending_message.chat_id, pending_message.sender_id,
        pending_message.room_type, pending_message.created_at
    `, [userId, [...new Set(messageIds)], deviceId])

    const acknowledgedPrivateMessages = new Set()
    for (const message of removedMessages) {
      if (message.chat_id && message.sender_id && ['private', 'group', 'groupe'].includes(message.room_type)) {
        await client.query(`
          INSERT INTO chat_message_refs (id, chat_id, sender_id, room_type, created_at)
          VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (id) DO NOTHING
        `, [message.id, message.chat_id, message.sender_id, message.room_type === 'groupe' ? 'group' : message.room_type, Number(message.created_at) || Date.now()])
      }
      if (message.room_type !== 'private' || acknowledgedPrivateMessages.has(message.id)) continue
      acknowledgedPrivateMessages.add(message.id)
      const at = Date.now()
      const { rows: statuses } = await client.query(`
        UPDATE private_message_status
        SET status = CASE WHEN status = 'Seen' THEN status ELSE 'Delivered' END,
            status_at = CASE WHEN status = 'Seen' THEN status_at ELSE $4 END,
            updated_at = NOW()
        WHERE message_id = $1 AND sender_id = $2 AND recipient_id = $3
        RETURNING status, status_at
      `, [message.id, message.sender_id, userId, at])
      const status = statuses[0]?.status || 'Delivered'
      const statusAt = statuses[0]?.status_at || at
      const { rows: blockedPair } = await client.query(`
        SELECT 1 FROM blocked_users
        WHERE (user_id = $1 AND blocked_user_id = $2)
           OR (user_id = $2 AND blocked_user_id = $1)
        LIMIT 1
      `, [message.sender_id, userId])
      if (!blockedPair.length) {
        statusEventsToQueue.push({
          recipientId: message.sender_id,
          eventName: 'message:status',
          payload: { msg_id: message.id, status, at: statusAt, actor_id: userId },
        })
      }
    }
    statusEvents.push(...await insertPendingChatEvents(client, statusEventsToQueue))
    await client.query('COMMIT')

    const deliverPendingEvents = globalThis.__qikchatDeliverPendingEvents
    if (typeof deliverPendingEvents === 'function') {
      const recipients = new Set([String(userId), ...statusEvents.map((event) => String(event.recipient_id))])
      for (const recipientId of recipients) void deliverPendingEvents(recipientId)
    }
    return res.json({ ok: true, acknowledged: removedMessages.length })
  } catch (error) {
    await client.query('ROLLBACK').catch((rollbackError) => console.error('Could not roll back message acknowledgement:', rollbackError))
    console.error('Could not acknowledge fetched chat messages:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not acknowledge chat messages.' })
  } finally {
    client.release()
  }
})

export default router
