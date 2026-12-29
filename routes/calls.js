import Router from 'express'

const router = Router()
const isUuid = (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)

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
