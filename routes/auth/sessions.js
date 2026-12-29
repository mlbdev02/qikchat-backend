import { randomBytes } from 'node:crypto'
import jwt from 'jsonwebtoken'
import Router from 'express'
import { pool } from '../../db/db.js'
import { authRateLimit } from '../../middleware/rateLimit.js'
import VerifJwt from '../../security/VerifJwt.js'
import { isJwtSecretConfigured, jwtSecret } from '../../config/env.js'
import createJwt from '../../security/createJwt.js'
import { createAuthSession, hashSessionToken } from '../../security/authSessions.js'

const router = Router()
const invalidRefreshResponse = (res) => res.status(401).json({
  code: 802,
  auth_error: 'refresh_token_invalid',
  msg: 'Your session has expired. Please sign in again.',
})

router.get('/api/auth/sessions', VerifJwt, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT id, device_name, auth_method, created_at, last_used_at, expires_at,
             (revoked_at IS NULL AND expires_at > NOW()) AS logged_in,
             CASE WHEN revoked_at IS NOT NULL THEN 'Logged out'
                  WHEN expires_at <= NOW() THEN 'Expired'
                  ELSE 'Logged in' END AS status,
             (id = $2::uuid) AS is_current
      FROM auth_sessions
      WHERE user_id = $1
      ORDER BY created_at DESC, id DESC
      LIMIT 50
    `, [req.user, req.authSessionId])
    return res.json({ code: 200, sessions: rows })
  } catch (error) {
    console.error('Could not load account login records:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not load login records.' })
  }
})

router.post('/api/auth/refresh', authRateLimit, async (req, res) => {
  const refreshToken = typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : ''
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(refreshToken)) return invalidRefreshResponse(res)
  if (!isJwtSecretConfigured) {
    return res.status(503).json({ code: 503, auth_error: 'server_misconfigured', msg: 'Authentication is unavailable.' })
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query(`
      SELECT sessions.id, sessions.user_id, users.acc_status, users.disabled_until,
             users.disabled_until <= NOW() AS disable_expired
      FROM auth_sessions sessions
      JOIN users ON users.id = sessions.user_id
      WHERE sessions.refresh_token_hash = $1
        AND sessions.revoked_at IS NULL
        AND sessions.expires_at > NOW()
      FOR UPDATE OF sessions, users
    `, [hashSessionToken(refreshToken)])
    const session = rows[0]
    if (!session) {
      await client.query('ROLLBACK')
      return invalidRefreshResponse(res)
    }
    if (session.acc_status !== 'active' && !session.disable_expired) {
      await client.query('ROLLBACK')
      return res.status(423).json({ code: 808, auth_error: 'account_disabled', msg: 'This account is disabled.' })
    }
    if (session.acc_status !== 'active' && session.acc_status !== 'disabled') {
      await client.query('ROLLBACK')
      return res.status(403).json({ code: 809, auth_error: 'account_unavailable', msg: 'This account is unavailable.' })
    }
    if (session.acc_status === 'disabled') {
      await client.query("UPDATE users SET acc_status = 'active', disabled_until = NULL WHERE id = $1", [session.user_id])
    }

    const nextRefreshToken = randomBytes(32).toString('base64url')
    const nextAccessToken = createJwt(session.user_id, session.id)
    await client.query(`
      UPDATE auth_sessions
      SET refresh_token_hash = $2, last_used_at = NOW()
      WHERE id = $1
    `, [session.id, hashSessionToken(nextRefreshToken)])
    await client.query('COMMIT')
    return res.json({ code: 200, token: nextAccessToken, refreshToken: nextRefreshToken })
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    console.error('Could not refresh authentication session:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not refresh your session.' })
  } finally {
    client.release()
  }
})

router.post('/api/auth/session/upgrade', authRateLimit, async (req, res) => {
  const legacyToken = typeof req.body?.token === 'string' ? req.body.token : ''
  if (!legacyToken || legacyToken.length > 8192) return invalidRefreshResponse(res)
  if (!isJwtSecretConfigured) {
    return res.status(503).json({ code: 503, auth_error: 'server_misconfigured', msg: 'Authentication is unavailable.' })
  }

  let legacyPayload
  try {
    legacyPayload = jwt.verify(legacyToken, jwtSecret, { algorithms: ['HS256'] })
  } catch {
    return invalidRefreshResponse(res)
  }
  if (!legacyPayload || typeof legacyPayload !== 'object' || legacyPayload.sid || legacyPayload.iss || legacyPayload.aud || !legacyPayload.sub) {
    return invalidRefreshResponse(res)
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query(
      'SELECT id, acc_status, disabled_until, disabled_until <= NOW() AS disable_expired FROM users WHERE id = $1 FOR UPDATE',
      [String(legacyPayload.sub)],
    )
    const user = rows[0]
    if (!user) {
      await client.query('ROLLBACK')
      return invalidRefreshResponse(res)
    }
    if (user.acc_status !== 'active' && !user.disable_expired) {
      await client.query('ROLLBACK')
      return res.status(423).json({ code: 808, auth_error: 'account_disabled', msg: 'This account is disabled.' })
    }
    if (user.acc_status !== 'active' && user.acc_status !== 'disabled') {
      await client.query('ROLLBACK')
      return res.status(403).json({ code: 809, auth_error: 'account_unavailable', msg: 'This account is unavailable.' })
    }
    if (user.acc_status === 'disabled') {
      await client.query("UPDATE users SET acc_status = 'active', disabled_until = NULL WHERE id = $1", [user.id])
    }

    const tokens = await createAuthSession(client, user.id, { legacyTokenHash: hashSessionToken(legacyToken) })
    await client.query('COMMIT')
    return res.json({ code: 200, ...tokens })
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    if (error?.code === 'LEGACY_SESSION_ALREADY_UPGRADED') {
      return res.status(409).json({ code: 409, auth_error: 'legacy_session_already_upgraded', msg: 'Please sign in again to secure this session.' })
    }
    console.error('Could not upgrade legacy authentication session:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not upgrade your session.' })
  } finally {
    client.release()
  }
})

router.post('/api/auth/logout', VerifJwt, async (req, res) => {
  try {
    await pool.query(
      'UPDATE auth_sessions SET revoked_at = NOW() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
      [req.authSessionId, req.user],
    )

    const io = globalThis.__qikchatIO
    if (io) {
      try {
        const sockets = await io.in(String(req.user)).fetchSockets()
        for (const socket of sockets) {
          if (socket.authSessionId === req.authSessionId) socket.disconnect(true)
        }
      } catch (error) {
        console.error('Could not disconnect logged-out socket session:', error?.message || error)
      }
    }
    return res.json({ code: 200, ok: true })
  } catch (error) {
    console.error('Could not revoke authentication session:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not sign out from this device.' })
  }
})

export default router
