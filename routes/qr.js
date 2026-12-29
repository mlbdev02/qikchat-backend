import Router from 'express'
import crypto from 'crypto'
import { pool } from '../db/db.js'
import VerifToken from '../security/VerifJwt.js'
import { createPrivateChat } from '../controllers/create_chat.js'

const router = Router()
const QR_TTL_MS = 5 * 60 * 1000

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex')

router.post('/api/qr/generate', VerifToken, async (req, res) => {
  try {
    const token = crypto.randomBytes(32).toString('base64url')
    const tokenHash = hashToken(token)
    const expiresAt = new Date(Date.now() + QR_TTL_MS)
    const oneTime = req.body?.oneTime !== false

    await pool.query(
      `INSERT INTO qr_tokens (token_hash, owner_user_id, expires_at, one_time)
       VALUES ($1, $2, $3, $4)`,
      [tokenHash, req.user, expiresAt, oneTime]
    )

    return res.status(201).send({ code: 201, token, expires_at: expiresAt.toISOString() })
  } catch (error) {
    console.error('QR generate error:', error)
    return res.status(500).send({ code: 500, msg: 'Unable to generate QR code.' })
  }
})

router.post('/api/qr/consume', VerifToken, async (req, res) => {
  const { token } = req.body || {}
  if (!token || typeof token !== 'string') {
    return res.status(400).send({ code: 400, msg: 'QR token is required.' })
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await client.query(
      `UPDATE qr_tokens
       SET used_at = CASE WHEN one_time THEN NOW() ELSE used_at END, used_by = $1
       WHERE token_hash = $2
         AND (one_time = false OR used_at IS NULL)
         AND expires_at > NOW()
         AND owner_user_id <> $1
       RETURNING owner_user_id`,
      [req.user, hashToken(token)]
    )

    if (!result.rows.length) {
      await client.query('ROLLBACK')
      return res.status(410).send({ code: 410, msg: 'QR code is expired, used, or invalid.' })
    }

    const ownerId = result.rows[0].owner_user_id
    const owner = await client.query(
      'SELECT id, name, qiktag, avatar FROM users WHERE id = $1',
      [ownerId]
    )
    const connection = owner.rows[0]
      ? await createPrivateChat(req.user, ownerId)
      : null
    if (connection?.chatId) {
      await client.query(`
        INSERT INTO user_friends (user_id, friend_id)
        VALUES ($1, $2), ($2, $1)
        ON CONFLICT (user_id, friend_id) DO NOTHING
      `, [req.user, ownerId])
    }
    await client.query('COMMIT')
    if (connection?.chatId) {
      const queueEvent = globalThis.__qikchatQueueEvent
      if (typeof queueEvent !== 'function') {
        throw new Error('Durable QR scan notifications are unavailable.')
      }
      try {
        await queueEvent(String(ownerId), 'qr:scanned', {
          scannerId: String(req.user),
          chatId: String(connection.chatId),
        })
      } catch (notificationError) {
        console.error('Could not queue QR scan notification:', notificationError)
      }
    }
    return res.status(200).send({ code: 200, user: owner.rows[0] || null, chatId: connection?.chatId || null })
  } catch (error) {
    await client.query('ROLLBACK')
    console.error('QR consume error:', error)
    if (error?.code === 'USER_BLOCKED') return res.status(403).send({ code: 403, msg: 'This connection is unavailable.' })
    return res.status(500).send({ code: 500, msg: 'Unable to consume QR code.' })
  } finally {
    client.release()
  }
})

export default router
