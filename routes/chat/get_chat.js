import Router from 'express'
import { getChatList, getChat } from '../../db/queries/fetch_query.js'
import VerifToken from '../../security/VerifJwt.js'
import { pool } from '../../db/db.js'
const router = Router();
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

router.get('/api/chat/get_chat_list', VerifToken, async (req, res) => {
  try {
    const user_id = req.user
    if (!user_id) {
      return
    }
    const chats = await getChatList(user_id)
    if (chats.length) {
      return res.status(200).send({
        code: 200,
        data: chats
      })
    }
    return res.status(404).send({
      code: 404,
      data: null,
      msg: 'No chats found.'
    })
  } catch (error) {
    console.error(error);
    return res.status(500).send({
      code: 500,
      data: null,
      msg: 'No chats found.'
    })
  }
})

router.get('/api/chat/message-status', VerifToken, async (req, res) => {
  const chatId = req.query.chat_id
  if (chatId !== undefined && (typeof chatId !== 'string' || !uuidPattern.test(chatId))) {
    return res.status(400).send({ code: 400, msg: 'A valid chat_id is required.' })
  }

  try {
    if (chatId) {
      const { rows: memberships } = await pool.query(
        `SELECT 1 FROM chat_members WHERE chat_id = $1 AND user_id = $2`,
        [chatId, req.user],
      )
      if (!memberships.length) return res.status(404).send({ code: 404, msg: 'Chat not found.' })
    }
    const { rows } = await pool.query(`
      SELECT message_id, status, status_at
      FROM private_message_status
      WHERE sender_id = $1 AND ($2::UUID IS NULL OR chat_id = $2::UUID)
      ORDER BY updated_at DESC
      LIMIT 5000
    `, [req.user, chatId || null])
    return res.status(200).send(rows)
  } catch (error) {
    console.error('Could not load private message statuses:', error)
    return res.status(500).send({ code: 500, msg: 'Could not load message statuses.' })
  }
})

export default router