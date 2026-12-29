import Router from 'express'
import { pool } from '../../db/db.js'
import VerifToken from '../../security/VerifJwt.js'

const router = Router()
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const getAuthenticatedUserId = (user) => typeof user === 'string'
  ? user
  : user?.id || user?.user_id || user?.sub

router.get('/api/chat/preferences/:chatId', VerifToken, async (req, res) => {
  const userId = getAuthenticatedUserId(req.user)
  const chatId = req.params.chatId
  if (!uuidPattern.test(String(chatId || ''))) return res.status(400).json({ ok: false, msg: 'Invalid chat ID.' })
  try {
    const { rows } = await pool.query(`
      SELECT COALESCE(preference.muted, false) AS muted
      FROM chat_members member
      LEFT JOIN chat_preferences preference
        ON preference.chat_id = member.chat_id AND preference.user_id = member.user_id
      WHERE member.chat_id = $1 AND member.user_id = $2
    `, [chatId, userId])
    if (!rows.length) return res.status(404).json({ ok: false, msg: 'Chat not found.' })
    return res.json({ ok: true, muted: Boolean(rows[0].muted) })
  } catch (error) {
    console.error('Could not load chat preferences:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not load chat preferences.' })
  }
})

router.put('/api/chat/preferences/mute', VerifToken, async (req, res) => {
  const userId = getAuthenticatedUserId(req.user)
  const chatId = req.body?.chat_id
  const muted = req.body?.muted
  if (!uuidPattern.test(String(chatId || '')) || typeof muted !== 'boolean') {
    return res.status(400).json({ ok: false, msg: 'Provide a chat ID and mute value.' })
  }
  try {
    const { rows: membership } = await pool.query(
      'SELECT 1 FROM chat_members WHERE chat_id = $1 AND user_id = $2',
      [chatId, userId],
    )
    if (!membership.length) return res.status(404).json({ ok: false, msg: 'Chat not found.' })
    const { rows } = await pool.query(`
      INSERT INTO chat_preferences (user_id, chat_id, muted)
      VALUES ($1, $2, $3)
      ON CONFLICT (user_id, chat_id) DO UPDATE
      SET muted = EXCLUDED.muted, updated_at = NOW()
      RETURNING muted
    `, [userId, chatId, muted])
    return res.json({ ok: true, muted: Boolean(rows[0]?.muted) })
  } catch (error) {
    console.error('Could not update chat mute preference:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not update chat mute preference.' })
  }
})

export default router
