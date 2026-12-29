import Router from 'express';
import { pool } from '../db/db.js';
import VerifToken from '../security/VerifJwt.js';

const router = Router();

const getAuthenticatedUserId = (user) => {
  if (typeof user === 'string') return user
  const candidate = user?.id || user?.user_id
  if (typeof candidate === 'string') return candidate
  const sub = user?.sub
  return typeof sub === 'string' ? sub : ''
}

const isUuid = (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)

router.post('/api/push/register', VerifToken, async (req, res) => {
  const userId = getAuthenticatedUserId(req.user)
  const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  const platform = typeof req.body?.platform === 'string' ? req.body.platform : null;
  const requestedKind = typeof req.body?.tokenKind === 'string' ? req.body.tokenKind : 'standard';
  const tokenKind = requestedKind === 'voip' && platform === 'ios' ? 'voip' : 'standard';
  const callEnabled = tokenKind === 'voip' || req.body?.callEnabled === true;
  const deviceId = Number(req.body?.deviceId);
  if (!isUuid(userId) || !token || token.length > 4096 || !['android', 'ios'].includes(platform) || (req.body?.deviceId !== undefined && (!Number.isInteger(deviceId) || deviceId < 1 || deviceId > 2_147_483_647))) return res.status(400).json({ ok: false, msg: 'Invalid push token or platform.' });
  const normalizedDeviceId = Number.isInteger(deviceId) && deviceId > 0 ? deviceId : null;
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    if (normalizedDeviceId) {
      await client.query(
        'DELETE FROM push_tokens WHERE user_id = $1 AND device_id = $2 AND platform = $3 AND token_kind = $4 AND token <> $5',
        [userId, normalizedDeviceId, platform, tokenKind, token],
      )
    }
    await client.query(`
      INSERT INTO push_tokens (user_id, token, device_id, platform, token_kind, call_enabled, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, NOW())
      ON CONFLICT (token) DO UPDATE SET
        user_id = EXCLUDED.user_id,
        device_id = EXCLUDED.device_id,
        platform = EXCLUDED.platform,
        token_kind = EXCLUDED.token_kind,
        call_enabled = push_tokens.call_enabled OR EXCLUDED.call_enabled,
        updated_at = NOW()
    `, [userId, token, normalizedDeviceId, platform, tokenKind, callEnabled])
    if (normalizedDeviceId) {
      await client.query(`
        INSERT INTO chat_devices (user_id, device_id, platform, last_seen_at)
        VALUES ($1, $2, $3, NOW())
        ON CONFLICT (user_id, device_id) DO UPDATE
        SET platform = EXCLUDED.platform, last_seen_at = NOW()
      `, [userId, normalizedDeviceId, platform])
    }
    await client.query('COMMIT')
    return res.json({ ok: true })
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    console.error('Could not register push token:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not register this device for notifications.' })
  } finally {
    client.release()
  }
});

router.post('/api/push/unregister-device', VerifToken, async (req, res) => {
  const userId = getAuthenticatedUserId(req.user)
  const deviceId = Number(req.body?.deviceId)
  if (!isUuid(userId) || !Number.isInteger(deviceId) || deviceId < 1 || deviceId > 2_147_483_647) {
    return res.status(400).json({ ok: false, msg: 'Invalid device.' })
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('DELETE FROM push_tokens WHERE user_id = $1 AND device_id = $2', [userId, deviceId])
    await client.query(
      'UPDATE chat_devices SET is_foreground = false, foreground_updated_at = NOW() WHERE user_id = $1 AND device_id = $2',
      [userId, deviceId],
    )
    await client.query('COMMIT')
    return res.json({ ok: true })
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    console.error('Could not unregister push device:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not unregister this device.' })
  } finally {
    client.release()
  }
})

router.post('/api/push/unregister', VerifToken, async (req, res) => {
  const userId = getAuthenticatedUserId(req.user)
  const token = typeof req.body?.token === 'string' ? req.body.token.trim() : ''
  if (!isUuid(userId) || !token || token.length > 4096) return res.status(400).json({ ok: false, msg: 'Invalid push token.' })
  try {
    await pool.query('DELETE FROM push_tokens WHERE user_id = $1 AND token = $2', [userId, token])
    return res.json({ ok: true })
  } catch (error) {
    console.error('Could not unregister push token:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not unregister this device.' })
  }
})

router.post('/api/push/device-presence', VerifToken, async (req, res) => {
  const userId = getAuthenticatedUserId(req.user)
  const deviceId = Number(req.body?.deviceId)
  const platform = typeof req.body?.platform === 'string' ? req.body.platform : ''
  const isForeground = req.body?.isForeground === true
  if (!isUuid(userId) || !Number.isInteger(deviceId) || deviceId < 1 || deviceId > 2_147_483_647
    || !['android', 'ios'].includes(platform)) {
    return res.status(400).json({ ok: false, msg: 'Invalid device presence.' })
  }
  try {
    await pool.query(`
      INSERT INTO chat_devices (user_id, device_id, platform, last_seen_at, is_foreground, foreground_updated_at)
      VALUES ($1, $2, $3, NOW(), $4, NOW())
      ON CONFLICT (user_id, device_id) DO UPDATE SET
        platform = EXCLUDED.platform,
        last_seen_at = NOW(),
        is_foreground = EXCLUDED.is_foreground,
        foreground_updated_at = NOW()
    `, [userId, deviceId, platform, isForeground])
    return res.json({ ok: true })
  } catch (error) {
    console.error('Could not update push device presence:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not update this device presence.' })
  }
})

export default router;
