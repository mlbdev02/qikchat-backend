import Router from 'express'
import { pool } from '../../db/db.js'
import { createPrivateChat } from '../../controllers/create_chat.js'
import VerifToken from '../../security/VerifJwt.js'

const router = Router()

router.post(['/api/chat/createConversation', '/api/chat/create_chat'], VerifToken, async (req, res) => {
  try {
    const sender = typeof req.user === 'string' ? req.user : req.user?.id || req.user?.user_id || req.user?.sub
    const receiver = req.body?.receiver || req.body?.toUser
    const chatId = req.body?.chatId
    if (!sender || !receiver || sender === receiver || (chatId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(chatId))) {
      return res.status(400).json({ success: false, msg: 'Invalid chat request' })
    }
    const created = await createPrivateChat(sender, receiver, chatId)
    if (req.body?.req_id) await pool.query('DELETE FROM chat_requests WHERE id = $1 AND receiver_id = $2', [req.body.req_id, sender])
    return res.status(created.alreadyExists ? 200 : 201).json({ success: true, code: 900, ...created })
  } catch (error) {
    console.error('Chat creation failed:', error)
    if (error?.code === 'USER_BLOCKED') {
      return res.status(403).json({
        success: false,
        code: 'USER_BLOCKED',
        blocker_id: error.blockerId,
        blocked_id: error.blockedId,
        msg: 'This chat is unavailable.',
      })
    }
    return res.status(500).json({ success: false, msg: 'Could not create chat' })
  }
})

export default router
