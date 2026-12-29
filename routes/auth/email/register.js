import { randomInt } from 'node:crypto'
import Router from 'express'
import bcrypt from 'bcryptjs'
import { pool } from '../../../db/db.js'
import { createAuthSession } from '../../../security/authSessions.js'
import { sendVerificationCode, sendPasswordResetCode } from '../verification/verif_email.js'
import { authRateLimit, verificationRateLimit } from '../../../middleware/rateLimit.js'

const router = Router()
const normalizeEmail = (value) => typeof value === 'string' ? value.trim().toLowerCase() : ''
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const makeCode = () => String(randomInt(100000, 1000000))
const MINIMUM_ACCOUNT_AGE = 18
const MAXIMUM_ACCOUNT_AGE = 120

const getAgeFromBirthdate = (value) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return null
  const [, yearText, monthText, dayText] = match
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) return null

  const birthdate = new Date(Date.UTC(year, month - 1, day))
  if (birthdate.getUTCFullYear() !== year || birthdate.getUTCMonth() !== month - 1 || birthdate.getUTCDate() !== day) return null

  const today = new Date()
  let age = today.getUTCFullYear() - year
  if (today.getUTCMonth() + 1 < month || (today.getUTCMonth() + 1 === month && today.getUTCDate() < day)) age -= 1
  return age
}

router.post('/api/verification/send/email', verificationRateLimit, async (req, res) => {
  const email = normalizeEmail(req.body?.email)
  if (!emailPattern.test(email)) return res.status(400).json({ code: 400, msg: 'Enter a valid email address.' })

  try {
    const existing = await pool.query('SELECT 1 FROM users WHERE LOWER(email) = $1 LIMIT 1', [email])
    if (existing.rowCount) return res.status(409).json({ code: 904, msg: 'Email is already registered.' })

    const code = makeCode()
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000)
    await pool.query(
      `INSERT INTO email_verif_codes (email, verification_code, created_at, expires_at, verified_at)
       VALUES ($1, $2, NOW(), $3, NULL)
       ON CONFLICT (email) DO UPDATE SET verification_code = EXCLUDED.verification_code,
         created_at = NOW(), expires_at = EXCLUDED.expires_at, verified_at = NULL`,
      [email, code, expiresAt],
    )
    try {
      console.log(email, code)
      await sendVerificationCode(email, code)
    } catch (mailError) {
      console.error(mailError)
      await pool.query('DELETE FROM email_verif_codes WHERE email = $1 AND verification_code = $2', [email, code])
      throw mailError
    }
    return res.status(201).json({ code: 201, msg: 'Verification code sent.' })
  } catch (error) {
    console.error('Could not send registration verification code:', error?.message || error)
    return res.status(503).json({ code: 503, msg: 'Could not send the verification email. Please try again later.' })
  }
})

router.post('/api/verification/check/email', verificationRateLimit, async (req, res) => {
  const email = normalizeEmail(req.body?.email)
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : ''
  if (!emailPattern.test(email) || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ code: 400, success: false, msg: 'Enter your email and six-digit code.' })
  }

  try {
    const { rows } = await pool.query(
      `UPDATE email_verif_codes SET verified_at = NOW()
       WHERE email = $1 AND verification_code = $2 AND expires_at > (NOW() AT TIME ZONE 'UTC')
       RETURNING email`,
      [email, code],
    )
    if (!rows[0]) return res.status(401).json({ code: 401, success: false, msg: 'The code is invalid or expired.' })
    return res.json({ code: 200, success: true })
  } catch (error) {
    console.error('Could not verify registration email:', error?.message || error)
    return res.status(500).json({ code: 500, success: false, msg: 'Could not verify this email.' })
  }
})

router.post('/api/auth/register', authRateLimit, async (req, res) => {
  const email = normalizeEmail(req.body?.email)
  const qiktag = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : ''
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
  const password = typeof req.body?.password === 'string' ? req.body.password : ''
  const birthdate = typeof req.body?.birthdate === 'string' ? req.body.birthdate.trim() : ''

  if (!emailPattern.test(email) || !/^[a-z0-9_.]{3,24}$/.test(qiktag) || !name || name.length > 60 || !/\p{L}/u.test(name)) {
    return res.status(400).json({ code: 908, msg: 'Check your name, email, and QikTag.' })
  }
  if (password.length < 8 || password.length > 128) return res.status(400).json({ code: 802, msg: 'Password must be at least 8 characters.' })
  const age = getAgeFromBirthdate(birthdate)
  if (age === null || age < 0 || age > MAXIMUM_ACCOUNT_AGE) {
    return res.status(400).json({ code: 908, msg: 'Enter a valid birth date.' })
  }
  if (age < MINIMUM_ACCOUNT_AGE) {
    return res.status(403).json({ code: 910, msg: 'You must be at least 18 years old to create an account.' })
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const duplicate = await client.query('SELECT 1 FROM users WHERE LOWER(email) = $1 OR LOWER(qiktag) = $2 LIMIT 1', [email, qiktag])
    if (duplicate.rowCount) {
      await client.query('ROLLBACK')
      const emailExists = await pool.query('SELECT 1 FROM users WHERE LOWER(email) = $1 LIMIT 1', [email])
      return res.status(409).json({ code: emailExists.rowCount ? 801 : 804, msg: emailExists.rowCount ? 'Email is already registered.' : 'QikTag is already in use.' })
    }

    const verified = await client.query(
      `SELECT email FROM email_verif_codes
       WHERE email = $1 AND verified_at >= NOW() - INTERVAL '30 minutes' AND expires_at > (NOW() AT TIME ZONE 'UTC')
       FOR UPDATE`,
      [email],
    )
    if (!verified.rowCount) {
      await client.query('ROLLBACK')
      return res.status(403).json({ code: 909, msg: 'Verify your email before creating an account.' })
    }

    const passwordHash = await bcrypt.hash(password, 12)
    const { rows } = await client.query(
      `INSERT INTO users (email, qiktag, name, password_hash, birthdate, acc_status)
       VALUES ($1, $2, $3, $4, $5, 'active')
       RETURNING id, email, qiktag, name, avatar, intro, tags, is_pro, joined_at`,
      [email, qiktag, name, passwordHash, birthdate],
    )
    await client.query('DELETE FROM email_verif_codes WHERE email = $1', [email])
    const session = await createAuthSession(client, rows[0].id, { deviceName: req.body?.deviceName, authMethod: 'password' })
    await client.query('COMMIT')

    return res.status(201).json({ user: rows[0], ...session, code: 201 })
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    if (error?.code === '23505') return res.status(409).json({ code: 804, msg: 'QikTag is already in use.' })
    console.error('Could not create account:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not create your account.' })
  } finally {
    client.release()
  }
})

router.post('/api/auth/password-reset/send', verificationRateLimit, async (req, res) => {
  const email = normalizeEmail(req.body?.email)
  if (!emailPattern.test(email)) return res.status(400).json({ code: 400, msg: 'Enter a valid email address.' })

  try {
    const { rowCount } = await pool.query('SELECT 1 FROM users WHERE LOWER(email) = $1 LIMIT 1', [email])
    if (rowCount) {
      const code = makeCode()
      await pool.query(
        `INSERT INTO password_reset_codes (email, verification_code, created_at, expires_at)
         VALUES ($1, $2, NOW(), NOW() + INTERVAL '10 minutes')
         ON CONFLICT (email) DO UPDATE SET verification_code = EXCLUDED.verification_code,
           created_at = NOW(), expires_at = EXCLUDED.expires_at`,
        [email, code],
      )
      try {
        await sendPasswordResetCode(email, code)
      } catch (mailError) {
        await pool.query('DELETE FROM password_reset_codes WHERE email = $1 AND verification_code = $2', [email, code])
        throw mailError
      }
    }
    return res.json({ code: 200, msg: 'If an account uses that email, a reset code has been sent.' })
  } catch (error) {
    console.error('Could not send password reset email:', error?.message || error)
    return res.status(503).json({ code: 503, msg: 'Could not send the reset email. Please try again later.' })
  }
})

router.post('/api/auth/password-reset/check', verificationRateLimit, async (req, res) => {
  const email = normalizeEmail(req.body?.email)
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : ''
  if (!emailPattern.test(email) || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ code: 400, success: false, msg: 'Enter a valid email and six-digit code.' })
  }

  try {
    const { rowCount } = await pool.query(
      'SELECT 1 FROM password_reset_codes WHERE email = $1 AND verification_code = $2 AND expires_at > NOW()',
      [email, code],
    )
    if (!rowCount) return res.status(401).json({ code: 401, success: false, msg: 'The code is invalid or expired.' })
    return res.json({ code: 200, success: true })
  } catch (error) {
    console.error('Could not validate password reset code:', error?.message || error)
    return res.status(500).json({ code: 500, success: false, msg: 'Could not validate this code.' })
  }
})

router.post('/api/auth/password-reset/complete', verificationRateLimit, async (req, res) => {
  const email = normalizeEmail(req.body?.email)
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : ''
  const password = typeof req.body?.password === 'string' ? req.body.password : ''
  if (!emailPattern.test(email) || !/^\d{6}$/.test(code)) return res.status(400).json({ code: 400, msg: 'Enter a valid email and six-digit code.' })
  if (password.length < 8 || password.length > 128) return res.status(400).json({ code: 802, msg: 'Password must be at least 8 characters.' })

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const resetCode = await client.query(
      'SELECT email FROM password_reset_codes WHERE email = $1 AND verification_code = $2 AND expires_at > NOW() FOR UPDATE',
      [email, code],
    )
    if (!resetCode.rowCount) {
      await client.query('ROLLBACK')
      return res.status(401).json({ code: 401, msg: 'The reset code is invalid or expired.' })
    }
    const { rows: updatedUsers } = await client.query(
      'UPDATE users SET password_hash = $1 WHERE LOWER(email) = $2 RETURNING id',
      [await bcrypt.hash(password, 12), email],
    )
    const userId = updatedUsers[0]?.id
    if (userId) await client.query('UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [userId])
    await client.query('DELETE FROM password_reset_codes WHERE email = $1', [email])
    await client.query('COMMIT')
    if (userId && globalThis.__qikchatIO) {
      const sockets = await globalThis.__qikchatIO.in(String(userId)).fetchSockets().catch(() => [])
      for (const socket of sockets) socket.disconnect(true)
    }
    return res.json({ code: 200, msg: 'Password updated. You can sign in now.' })
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    console.error('Could not reset password:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not reset your password.' })
  } finally {
    client.release()
  }
})

router.post('/api/auth/check_username', authRateLimit, async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : ''
  if (!/^[a-z0-9_.]{3,24}$/.test(username)) return res.status(400).json({ code: 806, msg: 'QikTag must be 3–24 letters, numbers, dots, or underscores.' })
  try {
    const query = await pool.query('SELECT 1 FROM users WHERE LOWER(qiktag) = $1 LIMIT 1', [username])
    return res.json({ code: query.rowCount ? 804 : 805 })
  } catch (error) {
    console.error('Could not check QikTag:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not check this QikTag.' })
  }
})

export default router
