import jwt from 'jsonwebtoken'
import { isJwtSecretConfigured, jwtSecret } from '../config/env.js'

export const JWT_ISSUER = 'qikchat-api'
export const JWT_AUDIENCE = 'qikchat-mobile'
export const ACCESS_TOKEN_LIFETIME = '15m'

export default function createJwt(user_id, session_id) {
  if (!isJwtSecretConfigured) throw new Error('Set JWT_SECRET; production secrets must be at least 32 bytes long.')
  if (!user_id || !session_id) throw new Error('A user ID and session ID are required to issue an access token.')
  return jwt.sign(
    { sub: String(user_id), sid: String(session_id) },
    jwtSecret,
    {
      algorithm: 'HS256',
      audience: JWT_AUDIENCE,
      expiresIn: ACCESS_TOKEN_LIFETIME,
      issuer: JWT_ISSUER,
    },
  )
}
