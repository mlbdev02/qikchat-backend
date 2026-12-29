import jwt from 'jsonwebtoken'
import { isJwtSecretConfigured, jwtSecret } from '../../config/env.js'
import { pool } from '../../db/db.js'
import { JWT_AUDIENCE, JWT_ISSUER } from '../../security/createJwt.js'

export default async function VerifToken(token) {
  if (!token) return { userId: null, reason: 'missing_token' }
  if (!isJwtSecretConfigured) return { userId: null, reason: 'server_misconfigured' }
  let decoded;
  try {
    decoded = jwt.verify(token, jwtSecret, {
      algorithms: ['HS256'],
      audience: JWT_AUDIENCE,
      issuer: JWT_ISSUER,
    });
  } catch (error) {
    try {
      const legacy = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
      if (legacy && typeof legacy === 'object' && !legacy.sid && !legacy.iss && !legacy.aud && legacy.sub) {
        return { userId: null, reason: 'session_upgrade_required' }
      }
    } catch {
      // Fall through to the strict JWT verification error.
    }
    return { userId: null, reason: error?.name === 'TokenExpiredError' ? 'token_expired' : 'invalid_token' }
  }

  const userId = typeof decoded === 'string' ? '' : String(decoded.sub || '')
  const sessionId = typeof decoded === 'string' ? '' : String(decoded.sid || '')
  if (!userId || !sessionId) return { userId: null, reason: 'invalid_token' }

  try {
    const { rows } = await pool.query(`
      SELECT 1 FROM auth_sessions
      WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > NOW()
      LIMIT 1
    `, [sessionId, userId])
    if (!rows[0]) return { userId: null, reason: 'session_revoked' }
  } catch (error) {
    console.error('Could not verify socket session:', error?.message || error)
    return { userId: null, reason: 'server_unavailable' }
  }

  return {
    userId,
    sessionId,
    expiresAt: Number(decoded.exp) * 1000,
    reason: null,
  }
}
