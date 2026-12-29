import { createHash, randomBytes, randomUUID } from 'node:crypto'
import createJwt from './createJwt.js'

export const REFRESH_SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000

export const hashSessionToken = (token) =>
  createHash('sha256').update(String(token)).digest('hex')

export async function createAuthSession(client, userId, {
  legacyTokenHash = null,
  deviceName = 'Unknown device',
  authMethod = 'password',
} = {}) {
  const sessionId = randomUUID()
  const refreshToken = randomBytes(32).toString('base64url')
  const refreshTokenHash = hashSessionToken(refreshToken)
  const expiresAt = new Date(Date.now() + REFRESH_SESSION_LIFETIME_MS)
  const accessToken = createJwt(userId, sessionId)

  const { rows } = await client.query(`
    INSERT INTO auth_sessions (id, user_id, refresh_token_hash, legacy_token_hash, device_name, auth_method, expires_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT DO NOTHING
    RETURNING id
  `, [
    sessionId,
    String(userId),
    refreshTokenHash,
    legacyTokenHash,
    typeof deviceName === 'string' && deviceName.trim() ? deviceName.trim().slice(0, 80) : 'Unknown device',
    authMethod === 'google' ? 'google' : 'password',
    expiresAt,
  ])

  if (!rows[0]) {
    const error = new Error('This legacy session has already been upgraded. Sign in again to continue.')
    error.code = 'LEGACY_SESSION_ALREADY_UPGRADED'
    throw error
  }

  return { token: accessToken, refreshToken }
}
