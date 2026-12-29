import { pool } from '../../db/db.js'
import Router from 'express'
import VerifToken from '../../security/VerifJwt.js'
import { createPrivateChat } from '../../controllers/create_chat.js'
import { notifyChatRequest } from '../../services/userNotifications.js'

const router = Router()

const createFriendship = async (firstId, secondId) => {
  await pool.query(`
    INSERT INTO user_friends (user_id, friend_id)
    VALUES ($1, $2), ($2, $1)
    ON CONFLICT (user_id, friend_id) DO NOTHING
  `, [firstId, secondId])
}

const createOrGetChatRequest = async (senderId, receiverId) => {
  const { rows: created } = await pool.query(`
    INSERT INTO chat_requests (sender_id, receiver_id, expires_at)
    VALUES ($1, $2, NOW() + INTERVAL '14 days')
    ON CONFLICT (sender_id, receiver_id) DO UPDATE
    SET created_at = NOW(), expires_at = NOW() + INTERVAL '14 days'
    WHERE chat_requests.expires_at <= NOW()
    RETURNING id, expires_at
  `, [senderId, receiverId])
  if (created[0]) return { ...created[0], created: true }

  const { rows: active } = await pool.query(`
    SELECT id, expires_at FROM chat_requests
    WHERE sender_id = $1 AND receiver_id = $2 AND expires_at > NOW()
    LIMIT 1
  `, [senderId, receiverId])
  if (!active[0]) throw new Error('Could not create or retrieve the chat request.')
  return { ...active[0], created: false }
}

const notifyChatRequestRecipient = async (request, senderId, receiverId, label) => {
  if (!request.created) return
  const queueEvent = globalThis.__qikchatQueueEvent
  if (typeof queueEvent === 'function') {
    try {
      await queueEvent(String(receiverId), 'request:new', {
        requestId: request.id,
        senderId: String(senderId),
      })
    } catch (error) {
      console.error(`Could not notify recipient about ${label}:`, error)
    }
  }
  try {
    await notifyChatRequest(receiverId, request.id, senderId)
  } catch (error) {
    console.error(`Could not send ${label} notification:`, error)
  }
}

router.post(['/api/users/friends/request', '/api/users/qiktag/request'], VerifToken, async (req, res) => {
  const sender = String(req.user?.id || req.user?.user_id || req.user)
  // console.log('Hello from backend request route')
  const receiver = req.body?.receiver || req.body?.toUser
  if (req.path.endsWith('/qiktag/request')) {
    const tag = String(req.body?.qiktag || '').trim().replace(/^@+/, '')
    if (!tag) return res.status(400).json({ success: false, msg: 'Qiktag is required.' })
    const { rows } = await pool.query(`
      SELECT id, name, qiktag, avatar FROM users
      WHERE lower(qiktag) = lower($1) AND id <> $2
        AND acc_status = 'active' AND qiktag_discoverable = true
      LIMIT 1
    `, [tag, sender])
    if (!rows[0]) return res.status(404).json({ success: false, msg: 'No user was found with that Qiktag.', status: 404 })
    const recipient = rows[0]
    const { rows: blocked } = await pool.query(
      `SELECT 1 FROM blocked_users
       WHERE (user_id = $1 AND blocked_user_id = $2)
          OR (user_id = $2 AND blocked_user_id = $1)
       LIMIT 1`,
      [sender, recipient.id],
    )
    if (blocked[0]) return res.status(403).json({ success: false, msg: 'This chat request is unavailable.' })
    const { rows: existing } = await pool.query(`
      SELECT c.id, EXISTS (
        SELECT 1 FROM user_friends relation
        WHERE relation.user_id = $1 AND relation.friend_id = $2
      ) AS is_friend
      FROM chats c
      JOIN chat_members first_member ON first_member.chat_id = c.id AND first_member.user_id = $1
      JOIN chat_members second_member ON second_member.chat_id = c.id AND second_member.user_id = $2
      WHERE c.type = 'private' LIMIT 1
    `, [sender, recipient.id])
    if (existing[0]?.is_friend) {
      return res.json({ success: true, chatId: existing[0].id, user: recipient, existing: true })
    }
    const request = await createOrGetChatRequest(sender, recipient.id)
    await notifyChatRequestRecipient(request, sender, recipient.id, 'QikTag request')
    return res.status(request.created ? 201 : 200).json({
      success: true,
      code: request.created ? 902 : 200,
      requestId: request.id,
      expiresAt: request.expires_at,
      pending: true,
      user: recipient,
    })
  }
  if (!receiver || sender === String(receiver)) return res.status(400).json({ success: false, msg: 'Invalid recipient.' })
  try {
    const { rows: recipient } = await pool.query(
      `SELECT id, name, qiktag, avatar FROM users
       WHERE id = $1 AND acc_status = 'active'`,
      [receiver],
    )
    if (!recipient[0]) return res.status(404).json({ success: false, msg: 'User not found.' })

    const { rows: blocked } = await pool.query(
      `SELECT 1 FROM blocked_users
       WHERE (user_id = $1 AND blocked_user_id = $2)
          OR (user_id = $2 AND blocked_user_id = $1)
       LIMIT 1`,
      [sender, receiver],
    )
    if (blocked[0]) return res.status(403).json({ success: false, msg: 'This chat request is unavailable.' })

    const { rows: existingChat } = await pool.query(`
      SELECT c.id, EXISTS (
        SELECT 1 FROM user_friends relation
        WHERE relation.user_id = $1 AND relation.friend_id = $2
      ) AS is_friend
      FROM chats c
      JOIN chat_members first_member ON first_member.chat_id = c.id AND first_member.user_id = $1
      JOIN chat_members second_member ON second_member.chat_id = c.id AND second_member.user_id = $2
      WHERE c.type = 'private'
        AND (SELECT COUNT(DISTINCT member.user_id) FROM chat_members member WHERE member.chat_id = c.id) = 2
      LIMIT 1
    `, [sender, receiver])
    if (existingChat[0]?.is_friend) {
      return res.json({ success: true, chatId: existingChat[0].id, user: recipient[0], existing: true })
    }

    const { rows: reciprocalRequest } = await pool.query(
      'SELECT id FROM chat_requests WHERE sender_id = $1 AND receiver_id = $2 AND expires_at > NOW() LIMIT 1',
      [receiver, sender],
    )
    if (reciprocalRequest[0]) {
      const chat = await createPrivateChat(sender, receiver)
      await createFriendship(sender, receiver)
      await pool.query('DELETE FROM chat_requests WHERE sender_id = $1 AND receiver_id = $2', [receiver, sender])
      return res.status(201).json({ success: true, chatId: chat.chatId, user: recipient[0], accepted: true })
    }

    const request = await createOrGetChatRequest(sender, receiver)
    await notifyChatRequestRecipient(request, sender, receiver, 'chat request')


    return res.status(request.created ? 201 : 200).json({
      success: true,
      code: request.created ? 902 : 200,
      requestId: request.id,
      expiresAt: request.expires_at,
      pending: true,
    })
  } catch (error) {
    console.error('Could not send chat request:', error)
    if (error?.code === 'USER_BLOCKED') return res.status(403).json({ success: false, msg: 'This chat request is unavailable.' })
    return res.status(500).json({ success: false, msg: 'Could not send this chat request.' })
  }
})

router.delete('/api/users/friends/request/:receiverId', VerifToken, async (req, res) => {
  const senderId = String(req.user?.id || req.user?.user_id || req.user)
  const receiverId = String(req.params.receiverId || '')
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  if (!uuidPattern.test(senderId) || !uuidPattern.test(receiverId) || senderId === receiverId) {
    return res.status(400).json({ success: false, msg: 'Invalid request.' })
  }

  try {
    const { rows } = await pool.query(
      `DELETE FROM chat_requests
       WHERE sender_id = $1 AND receiver_id = $2
       RETURNING id`,
      [senderId, receiverId],
    )
    if (!rows[0]) return res.status(404).json({ success: false, msg: 'Request not found.' })

    const queueEvent = globalThis.__qikchatQueueEvent
    if (typeof queueEvent === 'function') {
      try {
        await queueEvent(receiverId, 'request:cancelled', {
          requestId: String(rows[0].id),
          senderId,
        })
      } catch (error) {
        console.error('Could not notify recipient that a request was cancelled:', error)
      }
    }

    return res.json({ success: true, requestId: String(rows[0].id) })
  } catch (error) {
    console.error('Could not cancel chat request:', error)
    return res.status(500).json({ success: false, msg: 'Could not cancel this request.' })
  }
})

export default router
