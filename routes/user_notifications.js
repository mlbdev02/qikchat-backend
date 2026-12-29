import Router from 'express'
import { pool } from '../db/db.js'
import VerifToken from '../security/VerifJwt.js'

const router = Router()
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const getUserId = (user) => String(user?.id || user?.user_id || user || '')

router.get('/api/notifications', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user)
    const { rows } = await pool.query(`
      SELECT n.id, n.type, n.title, n.body, n.created_at, n.read_at,
             n.bubble_id, n.post_id, n.reply_id, n.invitation_id,
             invitation.status AS invitation_status,
             b.name AS bubble_name,
             post.attachments -> 0 AS post_preview,
             actor.id AS actor_id, actor.name AS actor_name,
             actor.qiktag AS actor_qiktag, actor.avatar AS actor_avatar
      FROM user_notifications n
      LEFT JOIN bubbles b ON b.id = n.bubble_id
      LEFT JOIN users actor ON actor.id = n.actor_id
      LEFT JOIN bubble_posts post ON post.id = n.post_id
      LEFT JOIN bubble_invitations invitation ON invitation.id = n.invitation_id
      WHERE n.recipient_id = $1
        AND (
          (n.type IN ('bubble_activity', 'bubble_mention', 'bubble_comment', 'bubble_like') AND (n.post_id IS NULL OR (post.deleted_at IS NULL AND post.expires_at > NOW())))
          OR n.type IN ('bubble_warning', 'bubble_moderation')
          OR (n.type = 'bubble_invite' AND invitation.status = 'pending')
        )
        AND (n.type IN ('bubble_warning', 'bubble_moderation') OR NOT EXISTS (
          SELECT 1 FROM blocked_users bu
          WHERE (bu.user_id = $1 AND bu.blocked_user_id = n.actor_id)
             OR (bu.user_id = n.actor_id AND bu.blocked_user_id = $1)
        ))
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT 100
    `, [userId])
    const unreadResult = await pool.query(`
      SELECT COUNT(*)::int AS count
      FROM user_notifications n
      LEFT JOIN bubble_posts post ON post.id = n.post_id
      LEFT JOIN bubble_invitations invitation ON invitation.id = n.invitation_id
      WHERE n.recipient_id = $1
        AND n.read_at IS NULL
        AND (
          (n.type IN ('bubble_activity', 'bubble_mention', 'bubble_comment', 'bubble_like') AND (n.post_id IS NULL OR (post.deleted_at IS NULL AND post.expires_at > NOW())))
          OR n.type IN ('bubble_warning', 'bubble_moderation')
          OR (n.type = 'bubble_invite' AND invitation.status = 'pending')
        )
        AND (n.type IN ('bubble_warning', 'bubble_moderation') OR NOT EXISTS (
          SELECT 1 FROM blocked_users bu
          WHERE (bu.user_id = $1 AND bu.blocked_user_id = n.actor_id)
             OR (bu.user_id = n.actor_id AND bu.blocked_user_id = $1)
        ))
    `, [userId])
    return res.json({ ok: true, notifications: rows, unreadCount: unreadResult.rows[0]?.count || 0 })
  } catch (error) {
    console.error('Could not load notifications:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not load notifications.' })
  }
})

router.post('/api/notifications/read-all', VerifToken, async (req, res) => {
  try {
    await pool.query(`
      UPDATE user_notifications SET read_at = NOW()
      WHERE recipient_id = $1 AND type IN ('bubble_activity', 'bubble_mention', 'bubble_comment', 'bubble_like', 'bubble_invite', 'bubble_warning', 'bubble_moderation') AND read_at IS NULL
    `, [getUserId(req.user)])
    return res.json({ ok: true })
  } catch (error) {
    console.error('Could not mark notifications as read:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not update notifications.' })
  }
})

router.post('/api/notifications/:notificationId/read', VerifToken, async (req, res) => {
  const { notificationId } = req.params
  if (!uuidPattern.test(notificationId)) return res.status(400).json({ ok: false, msg: 'Invalid notification.' })
  try {
    const result = await pool.query(`
      UPDATE user_notifications SET read_at = COALESCE(read_at, NOW())
      WHERE id = $1 AND recipient_id = $2 AND type IN ('bubble_activity', 'bubble_mention', 'bubble_comment', 'bubble_like', 'bubble_invite', 'bubble_warning', 'bubble_moderation')
    `, [notificationId, getUserId(req.user)])
    if (!result.rowCount) return res.status(404).json({ ok: false, msg: 'Notification not found.' })
    return res.json({ ok: true })
  } catch (error) {
    console.error('Could not mark notification as read:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not update this notification.' })
  }
})

router.delete('/api/notifications', VerifToken, async (req, res) => {
  try {
    await pool.query(
      "UPDATE bubble_invitations SET status = 'declined', responded_at = NOW() WHERE invitee_id = $1 AND status = 'pending'",
      [getUserId(req.user)],
    )
    await pool.query(
      "DELETE FROM user_notifications WHERE recipient_id = $1 AND type IN ('bubble_activity', 'bubble_mention', 'bubble_comment', 'bubble_like', 'bubble_invite', 'bubble_warning', 'bubble_moderation')",
      [getUserId(req.user)],
    )
    return res.json({ ok: true })
  } catch (error) {
    console.error('Could not clear notifications:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not clear notifications.' })
  }
})

export default router
