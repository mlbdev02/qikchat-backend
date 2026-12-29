import Router from 'express';
import { pool } from '../db/db.js'
import VerifToken from '../security/VerifJwt.js'
const router = Router();

router.get('/api/requests/mine/get', VerifToken, async (req, res) => {
  try {
    const userid = req.user;
    const find_notifications = await pool.query(`
      SELECT
        c.sender_id,
        c.receiver_id,
        c.id,
        c.created_at,
        u.avatar AS sender_avatar,
        u.name AS sender_name,
        u.qiktag AS sender_qiktag,
        u.qiktag AS sender_username,
        false AS is_verified
      FROM 
        chat_requests c
      JOIN 
        users u 
      ON 
        u.id = c.sender_id
      WHERE 
        c.receiver_id = $1
        AND c.expires_at > NOW()
    `, [userid])
    if (find_notifications.rows.length) {
      return res.status(200).send({
        data: find_notifications.rows,
        code: 904
      })
    }
    return res.status(200).send({
      data: [],
      msg: 'No requests found',
      code: 404
    })
  } catch (err) {
    console.error('Error:', err);
    return res.status(500).send({
      msg: 'Something went wrong, try again.',
      code: 500
    })
  }
});

router.post('/api/requests/:requestId/accept', VerifToken, async (req, res) => {
  try {
    const receiverId = String(req.user?.id || req.user?.user_id || req.user)
    const { rows } = await pool.query(
      'SELECT sender_id FROM chat_requests WHERE id = $1 AND receiver_id = $2 AND expires_at > NOW()',
      [req.params.requestId, receiverId],
    )
    if (!rows[0]) return res.status(404).json({ success: false, msg: 'Request not found.' })
    const { createPrivateChat } = await import('../controllers/create_chat.js')
    const chat = await createPrivateChat(rows[0].sender_id, receiverId)
    await pool.query(`
      INSERT INTO user_friends (user_id, friend_id)
      VALUES ($1, $2), ($2, $1)
      ON CONFLICT (user_id, friend_id) DO NOTHING
    `, [rows[0].sender_id, receiverId])
    await pool.query('DELETE FROM chat_requests WHERE id = $1 AND receiver_id = $2', [req.params.requestId, receiverId])
    return res.json({ success: true, chatId: chat.chatId, senderId: rows[0].sender_id })
  } catch (error) {
    console.error('Could not accept chat request:', error)
    return res.status(500).json({ success: false, msg: 'Could not accept this request.' })
  }
})

router.delete('/api/requests/:requestId', VerifToken, async (req, res) => {
  try {
    const receiverId = String(req.user?.id || req.user?.user_id || req.user)
    const { rowCount } = await pool.query(
      'DELETE FROM chat_requests WHERE id = $1 AND receiver_id = $2 AND expires_at > NOW()',
      [req.params.requestId, receiverId],
    )
    if (!rowCount) return res.status(404).json({ success: false, msg: 'Request not found.' })
    return res.json({ success: true })
  } catch (error) {
    console.error('Could not decline chat request:', error)
    return res.status(500).json({ success: false, msg: 'Could not decline this request.' })
  }
})

router.get('/api/requests/sent/get', VerifToken, async (req, res) => {
  try {
    const userid = req.user;
    const find_notifications = await pool.query(`
      SELECT
        c.sender_id,
        c.receiver_id,
        c.id,
        c.created_at,
        u.avatar AS receiver_avatar,
        u.name AS receiver_name,
        u.qiktag AS receiver_username
      FROM 
        chat_requests c
      JOIN 
        users u 
      ON 
        u.id = c.receiver_id
      WHERE
        c.sender_id = $1
        AND c.expires_at > NOW()
    `, [userid])
    if (find_notifications.rows.length) {
      return res.status(200).send({
        data: find_notifications.rows,
        code: 904
      })
    }
    return res.status(404).send({
      msg: 'No sent requests found',
      code: 404
    })
  } catch (err) {
    console.error('Error:', err);
    return res.status(500).send({
      msg: 'Something went wrong, try again.',
      code: 500
    })
  }
});

export default router
