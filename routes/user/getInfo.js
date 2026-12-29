import { Router } from 'express'
import { pool } from '../../db/db.js'
import VerifToken from '../../security/VerifJwt.js'
import bcrypt from 'bcryptjs'
import { verificationRateLimit } from '../../middleware/rateLimit.js'
import { uploadedMediaIsReferenced } from '../../services/mediaReferences.js'
import { deleteStoredMediaBatch } from '../../services/mediaStorage.js'
import {
  buildAccountDataExport,
  createCompressedAccountDataExport,
  sendAccountDataExportEmail,
} from '../../services/accountDataExport.js'

const router = Router()

const getUserId = (user) => String(typeof user === 'string' ? user : user?.id || user?.user_id || user?.sub || '')
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function parseHttpUrl(value) {
  if (value === null || value === '') return null
  if (typeof value !== 'string' || value.length > 2048) return undefined
  try {
    const parsed = new URL(value)
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.toString() : undefined
  } catch {
    return undefined
  }
}

router.get('/api/_/get_user', async (req, res) => {
  try {
    const user_id = req.query.user_id;
    if (typeof user_id !== 'string' || !uuidPattern.test(user_id)) {
      return res.status(401).send({
        code: 401,
        data: null
      })
    }
    const { rows } = await pool.query('SELECT id, qiktag, name, avatar FROM users WHERE id = $1', [user_id])
    if (!rows[0]) return res.status(404).send({
      code: 404,
      data: null
    })
    return res.status(200).send({ code: 200, data: rows[0] })
  } catch (error) {
    res.status(500).send({code: 500, error})
    console.error(error);
  }
})

router.post('/api/chat/contact-profiles/batch', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user)
    const requestedIds = Array.isArray(req.body?.userIds) ? req.body.userIds : []
    if (!uuidPattern.test(userId) || requestedIds.length > 500 || requestedIds.some((id) => typeof id !== 'string' || !uuidPattern.test(id))) {
      return res.status(400).json({ ok: false, msg: 'Invalid contact profile request.' })
    }
    const userIds = [...new Set(requestedIds.map(String).filter((id) => id !== userId))]
    if (!userIds.length) return res.json({ ok: true, profiles: [] })

    const { rows } = await pool.query(`
      SELECT DISTINCT
        contact.id::text AS user_id,
        contact.name,
        contact.qiktag,
        contact.avatar,
        contact.is_pro
      FROM users contact
      WHERE contact.id = ANY($2::uuid[])
        AND EXISTS (
          SELECT 1
          FROM chats chat
          JOIN chat_members mine ON mine.chat_id = chat.id AND mine.user_id = $1
          JOIN chat_members peer ON peer.chat_id = chat.id AND peer.user_id = contact.id
          WHERE chat.type = 'private'
        )
    `, [userId, userIds])
    return res.json({ ok: true, profiles: rows })
  } catch (error) {
    console.error('Could not refresh contact profiles:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not refresh contact profiles.' })
  }
})

router.get('/api/_/get_user_profile', VerifToken, async (req, res) => {
  try {
    const user_id = typeof req.query.user_id === 'string' ? req.query.user_id : ''
    const sourcePostId = typeof req.query.source_post_id === 'string' ? req.query.source_post_id : ''
    const sourceContext = typeof req.query.source_context === 'string' ? req.query.source_context : 'author'
    const viewerId = getUserId(req.user)
    if (!uuidPattern.test(user_id) || !uuidPattern.test(viewerId) || (sourcePostId && !uuidPattern.test(sourcePostId))
      || !['author', 'mention'].includes(sourceContext) || (sourceContext === 'mention' && !sourcePostId)) {
      return res.status(400).send({
        code: 400,
        data: null
      })
    }
    const { rows } = await pool.query(`
      SELECT 
        u.id,
        u.qiktag, 
        u.name, 
        u.avatar, 
        u.tags, 
        u.intro, 
        u.joined_at,
        (SELECT COUNT(DISTINCT cm.chat_id)::int FROM chat_members cm WHERE cm.user_id = u.id) AS chats,
        CASE WHEN u.id = $2 THEN (
          SELECT COUNT(*)::int
          FROM user_friends relation
          JOIN users friend ON friend.id = relation.friend_id AND friend.acc_status = 'active'
          WHERE relation.user_id = u.id
            AND NOT EXISTS (
              SELECT 1 FROM blocked_users blocked
              WHERE (blocked.user_id = u.id AND blocked.blocked_user_id = friend.id)
                 OR (blocked.user_id = friend.id AND blocked.blocked_user_id = u.id)
            )
        ) ELSE NULL END AS friends,
        EXISTS (
          SELECT 1 FROM user_friends relation
          WHERE relation.user_id = $2 AND relation.friend_id = u.id
        ) AS is_friend,
        EXISTS (
          SELECT 1 FROM blocked_users bu
          WHERE bu.user_id = $2 AND bu.blocked_user_id = u.id
        ) AS is_blocked,
        u.block_unknown_profile_visits_from_posts,
        (
          SELECT c.id FROM chats c
          JOIN chat_members viewer ON viewer.chat_id = c.id AND viewer.user_id = $2
          JOIN chat_members target ON target.chat_id = c.id AND target.user_id = u.id
          WHERE c.type = 'private'
          LIMIT 1
        ) AS existing_chat_id,
        (
          SELECT request.expires_at FROM chat_requests request
          WHERE request.sender_id = $2 AND request.receiver_id = u.id
            AND request.expires_at > NOW()
          LIMIT 1
        ) AS pending_request_expires_at,
        (
          SELECT request.id FROM chat_requests request
          WHERE request.sender_id = u.id AND request.receiver_id = $2
            AND request.expires_at > NOW()
          LIMIT 1
        ) AS incoming_request_id
      FROM 
        users u
      WHERE
        u.id = $1 AND u.acc_status = 'active'
        AND ($3::uuid IS NULL OR EXISTS (
          SELECT 1
          FROM bubble_posts bp
          JOIN bubbles b ON b.id = bp.bubble_id AND b.expires_at > NOW()
          WHERE bp.id = $3::uuid AND bp.deleted_at IS NULL AND bp.expires_at > NOW()
            AND (b.visibility = 'public' OR b.owner_id = $2 OR EXISTS (
              SELECT 1 FROM bubble_members viewer WHERE viewer.bubble_id = b.id AND viewer.user_id = $2
            ))
            AND (
              ($4::text = 'author' AND bp.author_id = u.id AND bp.profile_access = true)
              OR ($4::text = 'mention' AND (
                b.owner_id = u.id OR EXISTS (
                  SELECT 1 FROM bubble_members mentioned
                  WHERE mentioned.bubble_id = b.id AND mentioned.user_id = u.id
                )
              ))
            ))
        )
        AND (u.block_unknown_profile_visits_from_posts = false OR $1 = $2 OR EXISTS (
          SELECT 1 FROM user_friends relation
          WHERE relation.user_id = $2 AND relation.friend_id = u.id
        ))`,
      [user_id, viewerId, sourcePostId || null, sourceContext])
    if(rows.length){
      return res.status(200).send({ code: 200, data: {
        ...rows[0],
        isBlocked: Boolean(rows[0].is_blocked),
        isFriend: Boolean(rows[0].is_friend),
        existing_chat_id: rows[0].existing_chat_id || null,
      }})
    }
    if (sourcePostId) {
      return res.status(403).send({
        code: 403,
        auth_error: 'profile_visit_restricted',
        msg: 'This profile is not available to you.',
      })
    }
    const { rows: accountRows } = await pool.query(
      "SELECT 1 FROM users WHERE id = $1 AND acc_status = 'active'",
      [user_id],
    )
    if (accountRows.length) {
      return res.status(403).send({
        code: 403,
        auth_error: 'profile_visit_restricted',
        msg: 'This profile is not available to you.',
      })
    }
    return res.status(404).send({
      code: 404,
      data: null
    })
  } catch (error) {
    res.status(500).send({code: 500, error, data: null})
    console.error(error);
  }
})

router.patch('/api/user/profile', VerifToken, async (req, res) => {
  const userId = getUserId(req.user)
  const updates = []
  const values = []
  const body = req.body || {}

  if (Object.hasOwn(body, 'name')) {
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name || name.length > 60 || !/\p{L}/u.test(name)) {
      return res.status(400).json({ code: 400, msg: 'Name must be 1–60 characters and include a letter.' })
    }
    values.push(name)
    updates.push(`name = $${values.length}`)
  }

  if (Object.hasOwn(body, 'intro')) {
    const intro = typeof body.intro === 'string' ? body.intro.trim() : ''
    if (intro.length > 160) return res.status(400).json({ code: 400, msg: 'Bio must be 160 characters or fewer.' })
    values.push(intro || null)
    updates.push(`intro = $${values.length}`)
  }

  if (Object.hasOwn(body, 'avatar')) {
    const avatar = parseHttpUrl(body.avatar)
    if (avatar === undefined) return res.status(400).json({ code: 400, msg: 'Avatar must be an HTTP or HTTPS URL.' })
    values.push(avatar)
    updates.push(`avatar = $${values.length}`)
  }

  if (!updates.length) return res.status(400).json({ code: 400, msg: 'No profile changes were provided.' })
  values.push(userId)

  try {
    const { rows } = await pool.query(
      `UPDATE users SET ${updates.join(', ')} WHERE id = $${values.length} RETURNING id, name, qiktag, avatar, intro, tags, joined_at`,
      values,
    )
    if (!rows[0]) return res.status(404).json({ code: 404, msg: 'User not found.' })
    return res.json({ code: 200, user: rows[0] })
  } catch (error) {
    console.error('Could not update user profile:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not update your profile.' })
  }
})

router.get('/api/user/privacy', VerifToken, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT read_receipts_enabled, online_status_visible, qiktag_discoverable, block_unknown_profile_visits_from_posts FROM users WHERE id = $1',
      [getUserId(req.user)],
    )
    if (!rows[0]) return res.status(404).json({ code: 404, msg: 'User not found.' })
    return res.json({ code: 200, settings: rows[0] })
  } catch (error) {
    console.error('Could not load privacy settings:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not load privacy settings.' })
  }
})

router.patch('/api/user/privacy', VerifToken, async (req, res) => {
  const body = req.body || {}
  const fields = ['read_receipts_enabled', 'online_status_visible', 'qiktag_discoverable', 'block_unknown_profile_visits_from_posts'].filter((field) => Object.hasOwn(body, field))
  if (!fields.length || fields.some((field) => typeof body[field] !== 'boolean')) {
    return res.status(400).json({ code: 400, msg: 'Provide a boolean value for a privacy setting.' })
  }
  const values = fields.map((field) => body[field])
  const assignments = fields.map((field, index) => `${field} = $${index + 1}`).join(', ')
  values.push(getUserId(req.user))
  try {
    const { rows } = await pool.query(
      `UPDATE users SET ${assignments} WHERE id = $${values.length} RETURNING read_receipts_enabled, online_status_visible, qiktag_discoverable, block_unknown_profile_visits_from_posts`,
      values,
    )
    if (!rows[0]) return res.status(404).json({ code: 404, msg: 'User not found.' })
    return res.json({ code: 200, settings: rows[0] })
  } catch (error) {
    console.error('Could not update privacy settings:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not update privacy settings.' })
  }
})

router.get('/api/user/notification-preferences', VerifToken, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT notification_preferences FROM users WHERE id = $1', [getUserId(req.user)])
    if (!rows[0]) return res.status(404).json({ code: 404, msg: 'User not found.' })
    return res.json({ code: 200, preferences: rows[0].notification_preferences })
  } catch (error) {
    console.error('Could not load notification preferences:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not load notification preferences.' })
  }
})

router.patch('/api/user/notification-preferences', VerifToken, async (req, res) => {
  const allowed = ['chat_requests', 'mentions_tags', 'comments', 'likes', 'message_previews']
  const changes = Object.fromEntries(allowed
    .filter((field) => Object.hasOwn(req.body || {}, field))
    .map((field) => [field, req.body[field]]))
  if (!Object.keys(changes).length || Object.values(changes).some((value) => typeof value !== 'boolean')) {
    return res.status(400).json({ code: 400, msg: 'Provide one or more boolean notification settings.' })
  }
  try {
    const { rows } = await pool.query(
      `UPDATE users
       SET notification_preferences = notification_preferences || $1::jsonb
       WHERE id = $2
       RETURNING notification_preferences`,
      [JSON.stringify(changes), getUserId(req.user)],
    )
    if (!rows[0]) return res.status(404).json({ code: 404, msg: 'User not found.' })
    return res.json({ code: 200, preferences: rows[0].notification_preferences })
  } catch (error) {
    console.error('Could not update notification preferences:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not update notification preferences.' })
  }
})

router.get('/api/user/blocked', VerifToken, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT u.id, u.name, u.qiktag, u.avatar, b.blocked_at
      FROM blocked_users b
      JOIN users u ON u.id = b.blocked_user_id
      WHERE b.user_id = $1
      ORDER BY b.blocked_at DESC
    `, [getUserId(req.user)])
    return res.json({ code: 200, users: rows })
  } catch (error) {
    console.error('Could not load blocked users:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not load blocked users.' })
  }
})

router.delete('/api/user/blocked/:userId', VerifToken, async (req, res) => {
  const blockedId = req.params.userId
  if (!uuidPattern.test(blockedId)) return res.status(400).json({ code: 400, msg: 'Invalid user ID.' })
  try {
    await pool.query('DELETE FROM blocked_users WHERE user_id = $1 AND blocked_user_id = $2', [getUserId(req.user), blockedId])
    return res.json({ code: 200 })
  } catch (error) {
    console.error('Could not unblock user:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not unblock this user.' })
  }
})

router.post('/api/user/account/disable', VerifToken, async (req, res) => {
  const durationHours = Number(req.body?.durationHours)
  if (![24, 168, 720].includes(durationHours)) {
    return res.status(400).json({ code: 400, msg: 'Choose a 1 day, 7 day, or 30 day timer.' })
  }
  try {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const { rows } = await client.query(`
        UPDATE users SET acc_status = 'disabled', disabled_until = NOW() + ($1 * INTERVAL '1 hour')
        WHERE id = $2
        RETURNING disabled_until
      `, [durationHours, getUserId(req.user)])
      if (!rows[0]) {
        await client.query('ROLLBACK')
        return res.status(404).json({ code: 404, msg: 'User not found.' })
      }
      await client.query('DELETE FROM push_tokens WHERE user_id = $1', [getUserId(req.user)])
      await client.query('UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [getUserId(req.user)])
      await client.query('COMMIT')
      const io = globalThis.__qikchatIO
      if (io) {
        const sockets = await io.in(String(getUserId(req.user))).fetchSockets().catch(() => [])
        for (const socket of sockets) socket.disconnect(true)
      }
      return res.json({ code: 200, disabled_until: rows[0].disabled_until })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  } catch (error) {
    console.error('Could not disable account:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not disable this account.' })
  }
})

router.delete('/api/user/account', VerifToken, verificationRateLimit, async (req, res) => {
  const password = typeof req.body?.password === 'string' ? req.body.password : ''
  if (!password) return res.status(400).json({ code: 400, msg: 'Enter your password to delete this account.' })
  try {
    const userId = getUserId(req.user)
    const client = await pool.connect()
    let mediaFiles = []
    let mediaCleanupPending = false
    try {
      await client.query('BEGIN')
      const { rows } = await client.query('SELECT password_hash FROM users WHERE id = $1 FOR UPDATE', [userId])
      if (!rows[0] || !(await bcrypt.compare(password, rows[0].password_hash))) {
        await client.query('ROLLBACK')
        return res.status(401).json({ code: 401, msg: 'The password is incorrect.' })
      }
      const { rows: reportsTable } = await client.query("SELECT to_regclass('public.user_reports') AS name")
      if (reportsTable[0]?.name) {
        await client.query('DELETE FROM user_reports WHERE reporter_id = $1 OR reported_user_id = $1', [userId])
      }
      const { rows: mediaRows } = await client.query(
        'SELECT filename FROM uploaded_media WHERE owner_id = $1 FOR UPDATE',
        [userId],
      )
      mediaFiles = mediaRows.map(({ filename }) => filename)
      await client.query(`
        DELETE FROM chats c
        WHERE c.type = 'private'
          AND EXISTS (SELECT 1 FROM chat_members mine WHERE mine.chat_id = c.id AND mine.user_id = $1)
      `, [userId])
      await client.query('DELETE FROM pending_messages WHERE sender_id = $1 OR toUser = $1', [userId])
      await client.query(
        'DELETE FROM message_media_refs WHERE sender_id = $1 OR filename = ANY($2::text[])',
        [userId, mediaFiles],
      )
      await client.query("UPDATE uploaded_media SET owner_id = '' WHERE owner_id = $1", [userId])
      await client.query('DELETE FROM users WHERE id = $1', [userId])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }

    if (mediaFiles.length) {
      try {
        const { rows: unusedMediaRows } = await pool.query(`
          SELECT media.filename
          FROM uploaded_media media
          WHERE media.filename = ANY($1::text[])
            AND NOT (${uploadedMediaIsReferenced})
        `, [mediaFiles])
        const unusedFiles = unusedMediaRows.map(({ filename }) => filename)
        const outcomes = await deleteStoredMediaBatch(unusedFiles)
        const deletedFiles = outcomes.filter((outcome) => outcome.ok).map((outcome) => outcome.identifier)
        const failedOutcomes = outcomes.filter((item) => !item.ok)
        mediaCleanupPending = failedOutcomes.length > 0
        for (const outcome of failedOutcomes) {
          console.error('Could not delete account media:', outcome.error?.message || outcome.error)
        }
        if (deletedFiles.length) {
          await pool.query('DELETE FROM uploaded_media WHERE filename = ANY($1::text[])', [deletedFiles])
        }
      } catch (error) {
        mediaCleanupPending = true
        console.error('Could not complete account media cleanup:', error?.message || error)
      }
    }

    const io = globalThis.__qikchatIO
    if (io) {
      try {
        const sockets = await io.in(String(userId)).fetchSockets()
        for (const socket of sockets) socket.disconnect(true)
      } catch (error) {
        console.error('Could not disconnect deleted account sessions:', error?.message || error)
      }
    }
    return res.json({ code: 200, deleted: true, mediaCleanupPending })
  } catch (error) {
    console.error('Could not delete account:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not delete this account.' })
  }
})

router.get('/api/user/data-request/requirements', VerifToken, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT email, password_hash IS NOT NULL AS requires_password FROM users WHERE id = $1',
      [getUserId(req.user)],
    )
    if (!rows[0]) return res.status(404).json({ code: 404, msg: 'Account not found.' })
    if (!rows[0].email) return res.status(409).json({ code: 409, msg: 'No verified account email is available.' })
    return res.json({ code: 200, requiresPassword: rows[0].requires_password })
  } catch (error) {
    console.error('Could not load data request requirements:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not prepare your data request.' })
  }
})

router.post('/api/user/data-request', VerifToken, verificationRateLimit, async (req, res) => {
  const userId = getUserId(req.user)
  const password = typeof req.body?.password === 'string' ? req.body.password : ''
  const client = await pool.connect()
  let transactionStarted = false
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    transactionStarted = true
    const { rows } = await client.query(
      'SELECT email, password_hash FROM users WHERE id = $1',
      [userId],
    )
    if (!rows[0]) {
      await client.query('ROLLBACK')
      transactionStarted = false
      return res.status(404).json({ code: 404, msg: 'Account not found.' })
    }
    if (!rows[0].email) {
      await client.query('ROLLBACK')
      transactionStarted = false
      return res.status(409).json({ code: 409, msg: 'No verified account email is available.' })
    }
    if (rows[0].password_hash && !password) {
      await client.query('ROLLBACK')
      transactionStarted = false
      return res.status(428).json({ code: 428, requiresPassword: true, msg: 'Confirm your account password to request your data.' })
    }
    if (rows[0].password_hash && !(await bcrypt.compare(password, rows[0].password_hash))) {
      await client.query('ROLLBACK')
      transactionStarted = false
      return res.status(401).json({ code: 401, msg: 'The password is incorrect.' })
    }

    const data = await buildAccountDataExport(client, userId)
    await client.query('COMMIT')
    transactionStarted = false
    const archive = await createCompressedAccountDataExport(data)
    await sendAccountDataExportEmail(rows[0].email, archive)
    return res.json({ code: 200, sent: true })
  } catch (error) {
    if (transactionStarted) await client.query('ROLLBACK').catch(() => undefined)
    console.error('Could not send account data export:', error?.message || error)
    if (error?.status === 413) {
      return res.status(413).json({ code: 413, msg: 'Your data export is too large to send by email.' })
    }
    return res.status(503).json({ code: 503, msg: 'Could not send your data export. Please try again later.' })
  } finally {
    client.release()
  }
})

router.post('/api/user/verify-password', VerifToken, verificationRateLimit, async (req, res) => {
  const password = typeof req.body?.password === 'string' ? req.body.password : ''
  if (!password) return res.status(400).json({ code: 400, msg: 'Password is required.' })
  try {
    const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [getUserId(req.user)])
    const matches = Boolean(rows[0]) && await bcrypt.compare(password, rows[0].password_hash)
    if (!matches) return res.status(401).json({ code: 401, msg: 'The password is incorrect.' })
    return res.json({ code: 200, verified: true })
  } catch (error) {
    console.error('Could not verify account password:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not verify your password.' })
  }
})

router.get('/api/user/friends', VerifToken, async (req, res) => {
  const userId = getUserId(req.user)
  if (!uuidPattern.test(userId)) return res.status(400).json({ ok: false, code: 400, msg: 'Invalid friend list request.' })
  try {
    const { rows } = await pool.query(`
      SELECT friend.id, friend.name, friend.qiktag, friend.avatar, friend.intro,
             relation.created_at AS friends_since
      FROM user_friends relation
      JOIN users friend ON friend.id = relation.friend_id AND friend.acc_status = 'active'
      WHERE relation.user_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users blocked
          WHERE (blocked.user_id = $1 AND blocked.blocked_user_id = friend.id)
             OR (blocked.user_id = friend.id AND blocked.blocked_user_id = $1)
        )
      ORDER BY relation.created_at DESC, friend.id DESC
    `, [userId])
    return res.json({ ok: true, code: 200, friends: rows })
  } catch (error) {
    console.error('Could not load friends:', error?.message || error)
    return res.status(500).json({ ok: false, code: 500, msg: 'Could not load friends.' })
  }
})

router.delete('/api/users/:friendId/friend', VerifToken, async (req, res) => {
  const userId = getUserId(req.user)
  const friendId = req.params.friendId
  if (!uuidPattern.test(userId) || !uuidPattern.test(friendId) || userId === friendId) {
    return res.status(400).json({ ok: false, code: 400, msg: 'Invalid friend request.' })
  }
  try {
    await pool.query(
      'DELETE FROM user_friends WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)',
      [userId, friendId],
    )
    return res.json({ ok: true, code: 200 })
  } catch (error) {
    console.error('Could not remove friend:', error?.message || error)
    return res.status(500).json({ ok: false, code: 500, msg: 'Could not remove this friend.' })
  }
})

router.patch('/api/user/tags', VerifToken, async (req, res) => {
  const inputTags = req.body?.tags
  if (!Array.isArray(inputTags) || inputTags.length > 10 || inputTags.some((tag) => typeof tag !== 'string')) {
    return res.status(400).send({ code: 400, msg: 'Provide up to 10 text tags.' })
  }

  const tags = []
  const seen = new Set()
  for (const rawTag of inputTags) {
    const tag = rawTag.trim().replace(/^#+/, '').slice(0, 24)
    const normalized = tag.toLocaleLowerCase()
    if (tag && !seen.has(normalized)) {
      seen.add(normalized)
      tags.push(tag)
    }
  }

  try {
    const { rows } = await pool.query(`
      UPDATE users
      SET tags = $1::jsonb
      WHERE id = $2
      RETURNING tags
    `, [JSON.stringify(tags), req.user])

    if (!rows.length) {
      return res.status(404).send({ code: 404, msg: 'User not found.' })
    }
    return res.status(200).send({ code: 200, tags: rows[0].tags })
  } catch (error) {
    console.error('Could not update profile tags:', error)
    return res.status(500).send({ code: 500, msg: 'Could not update profile tags.' })
  }
})

router.patch('/api/user/avatar', VerifToken, async (req, res) => {
  const avatar = parseHttpUrl(typeof req.body?.avatar === 'string' ? req.body.avatar.trim() : '')
  if (avatar === undefined) return res.status(400).send({ code: 400, msg: 'Avatar must be an HTTP or HTTPS URL.' })

  try {
    const { rows } = await pool.query(`
      UPDATE users
      SET avatar = $1
      WHERE id = $2
      RETURNING id, qiktag, name, avatar, is_pro
    `, [avatar, req.user])

    if (!rows.length) {
      return res.status(404).send({ code: 404, msg: 'User not found.' })
    }

    return res.status(200).send({ code: 200, user: rows[0] })
  } catch (error) {
    console.error('Could not update profile avatar:', error)
    return res.status(500).send({ code: 500, msg: 'Could not update profile avatar.' })
  }
})

export default router
