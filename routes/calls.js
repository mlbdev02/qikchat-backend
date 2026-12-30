import Router from 'express'
import VerifToken from '../security/VerifJwt.js'

const router = Router()
const isUuid = (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)

router.get('/api/calls/ice-servers', VerifToken, async (req, res) => {
  const keyId = process.env.CLOUDFLARE_TURN_KEY_ID?.trim()
  const keySecret = process.env.CLOUDFLARE_TURN_KEY_SECRET?.trim()
  if (!keyId || !keySecret) {
    return res.status(503).json({ ok: false, code: 'turn_not_configured', msg: 'Call relay service is not configured.' })
  }

  try {
    const response = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${keySecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: 86_400 }),
        signal: AbortSignal.timeout(8_000),
      },
    )
    if (!response.ok) {
      console.error(`Cloudflare TURN credential request failed with status ${response.status}.`)
      return res.status(502).json({ ok: false, code: 'turn_credentials_unavailable', msg: 'Call relay credentials are temporarily unavailable.' })
    }

    const payload = await response.json()
    if (!Array.isArray(payload?.iceServers) || payload.iceServers.length === 0) {
      console.error('Cloudflare TURN returned an invalid ICE server configuration.')
      return res.status(502).json({ ok: false, code: 'turn_credentials_invalid', msg: 'Call relay credentials are temporarily unavailable.' })
    }
    res.set('Cache-Control', 'no-store')
    return res.json({ ok: true, iceServers: payload.iceServers })
  } catch (error) {
    console.error('Could not generate Cloudflare TURN credentials:', error?.name || 'request failed')
    return res.status(502).json({ ok: false, code: 'turn_credentials_unavailable', msg: 'Call relay credentials are temporarily unavailable.' })
  }
})

router.post('/api/calls/:callId/decline', async (req, res) => {
  const userId = typeof req.body?.recipientUserId === 'string' ? req.body.recipientUserId : ''
  const callId = typeof req.params.callId === 'string' ? req.params.callId.trim() : ''
  const deviceId = req.body?.deviceId === undefined ? undefined : Number(req.body.deviceId)
  const actionToken = typeof req.get('x-call-action-token') === 'string'
    ? req.get('x-call-action-token').trim()
    : typeof req.body?.actionToken === 'string' ? req.body.actionToken.trim() : ''
  if (!isUuid(userId) || !callId || callId.length > 128 || !/^[A-Za-z0-9_-]{43}$/.test(actionToken)
    || (deviceId !== undefined && (!Number.isSafeInteger(deviceId) || deviceId < 1))) {
    return res.status(400).json({ ok: false, msg: 'Invalid incoming call action.' })
  }
  const declineIncomingCall = globalThis.__qikchatDeclineIncomingCall
  if (typeof declineIncomingCall !== 'function') {
    return res.status(503).json({ ok: false, msg: 'Call handling is not ready yet.' })
  }
  try {
    const result = await declineIncomingCall({ userId, deviceId, callId, actionToken })
    if (!result?.ok) return res.status(409).json({ ok: false, code: result?.code || 'call_not_declined' })
    return res.json({ ok: true, alreadyEnded: result.alreadyEnded === true })
  } catch (error) {
    console.error('Could not decline native incoming call:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not decline this call.' })
  }
})

export default router
