import jwt from 'jsonwebtoken'
import { isJwtSecretConfigured, jwtSecret } from '../config/env.js'
import { pool } from '../db/db.js'
import { JWT_AUDIENCE, JWT_ISSUER } from './createJwt.js'

export default async function VerifToken(req, res, next) {
  const token = req.headers.token;
  if (!token) return res.status(401).send({
    msg: 'Unauthorized',
    code: 401
  });

  if (!isJwtSecretConfigured) {
    return res.status(503).json({
      code: 503,
      auth_error: 'server_misconfigured',
      msg: 'Authentication is unavailable. Configure JWT_SECRET on the server.',
    });
  }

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
        return res.status(401).json({
          code: 802,
          auth_error: 'session_upgrade_required',
          msg: 'Your session needs a security upgrade. Please retry the request.',
        });
      }
    } catch {
      // Continue with the strict verification error below.
    }
    const expired = error?.name === 'TokenExpiredError';
    return res.status(401).json({
      code: 802,
      auth_error: expired ? 'token_expired' : 'invalid_token',
      msg: expired ? 'Your session has expired. Please log in again.' : 'Your session is no longer valid. Please log in again.',
    });
  }

  req.user = typeof decoded === 'string' ? '' : String(decoded.sub || '');
  req.authSessionId = typeof decoded === 'string' ? '' : String(decoded.sid || '');
  if (!req.user || !req.authSessionId) {
    return res.status(401).json({ code: 802, auth_error: 'invalid_token', msg: 'Your session is no longer valid. Please log in again.' });
  }

  try {
    const { rows } = await pool.query(
      `SELECT users.acc_status, users.disabled_until,
              users.disabled_until <= NOW() AS disable_expired
       FROM auth_sessions sessions
       JOIN users ON users.id = sessions.user_id
       WHERE sessions.id = $1
         AND sessions.user_id = $2
         AND sessions.revoked_at IS NULL
         AND sessions.expires_at > NOW()`,
      [req.authSessionId, req.user],
    )
    if (!rows[0]) {
      return res.status(401).json({
        code: 802,
        auth_error: 'session_revoked',
        msg: 'This session is no longer valid. Please sign in again.',
      })
    }
    if (rows[0].acc_status !== 'active' && !rows[0].disable_expired) {
      return res.status(423).json({ msg: 'This account is disabled.', code: 808 })
    }
    if (rows[0].acc_status !== 'active' && rows[0].disable_expired) {
      await pool.query("UPDATE users SET acc_status = 'active', disabled_until = NULL WHERE id = $1", [req.user])
    }
    next();
  } catch (error) {
    console.error('Could not verify authenticated account:', error?.message || error)
    return res.status(500).json({ code: 500, msg: 'Could not verify your account.' });
  }
}
