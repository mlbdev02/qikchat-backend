import Router from 'express'
import { pool } from '../../db/db.js'
import VerifToken from '../../security/VerifJwt.js'
import { CHAT_STATE_EVENTS } from '../../services/chatEvents.js'

const router = Router()
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const activityUsers = (alias) => `ARRAY[
  ${alias}.payload->>'actor_id',
  ${alias}.payload->>'sender_id',
  ${alias}.payload->>'actorId',
  ${alias}.payload->>'removedBy',
  ${alias}.payload->>'addedBy',
  ${alias}.payload->>'updatedBy',
  ${alias}.payload->>'requestedBy',
  ${alias}.payload->>'user_id',
  ${alias}.payload->>'target_id',
  ${alias}.payload->>'targetId',
  ${alias}.payload->>'memberId'
]`
const getAuthenticatedUserId = (user) => typeof user === 'string'
  ? user
  : user?.id || user?.user_id || user?.sub

router.get('/api/chat/activities/pending', VerifToken, async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 100, 1), 100)
  const phase = req.query.phase || 'all'
  const requestedDeviceId = Number(req.query.deviceId)
  const deviceId = Number.isSafeInteger(requestedDeviceId) && requestedDeviceId > 0 && requestedDeviceId <= 2_147_483_647
    ? requestedDeviceId
    : 1
  if (!['all', 'base', 'commands'].includes(phase)) {
    return res.status(400).json({ ok: false, msg: 'Phase must be all, base, or commands.' })
  }
  const userId = getAuthenticatedUserId(req.user)
  try {
    await pool.query(`
      DELETE FROM pending_chat_events pending_event
      USING blocked_users blocked_user
      WHERE pending_event.recipient_id = $1
        AND pending_event.recipient_device_id = $2
        AND NOT (pending_event.event_name = ANY($3::text[]))
        AND (
          (blocked_user.user_id = pending_event.recipient_id AND blocked_user.blocked_user_id::text = ANY(${activityUsers('pending_event')}))
          OR (blocked_user.blocked_user_id = pending_event.recipient_id AND blocked_user.user_id::text = ANY(${activityUsers('pending_event')}))
        )
    `, [userId, deviceId, [...CHAT_STATE_EVENTS]])

    const { rows } = await pool.query(`
      SELECT pending_event.id, pending_event.event_name, pending_event.payload,
        pending_event.recipient_device_id, pending_event.event_phase, pending_event.event_sequence, pending_event.created_at
      FROM pending_chat_events pending_event
      WHERE pending_event.recipient_id = $1
        AND pending_event.recipient_device_id = $4
        AND ($3::text = 'all' OR pending_event.event_phase = CASE WHEN $3::text = 'commands' THEN 1 ELSE 0 END)
        AND ($3::text <> 'commands' OR NOT EXISTS (
          SELECT 1 FROM pending_chat_events base_event
          WHERE base_event.recipient_id = pending_event.recipient_id
            AND base_event.recipient_device_id = pending_event.recipient_device_id
            AND base_event.event_phase = 0
        ))
        AND ($3::text <> 'commands' OR NOT EXISTS (
          SELECT 1 FROM pending_messages pending_message
          WHERE pending_message.touser = pending_event.recipient_id::text
            AND pending_message.recipient_device_id = pending_event.recipient_device_id
        ))
        AND NOT EXISTS (
          SELECT 1
          FROM pending_messages message
          WHERE message.touser = pending_event.recipient_id::text
            AND message.recipient_device_id = pending_event.recipient_device_id
            AND message.id = COALESCE(
              pending_event.payload->>'message_id',
              pending_event.payload->>'msg_id',
              pending_event.payload#>>'{value,message_id}',
              pending_event.payload#>>'{message,id}',
              pending_event.payload#>>'{value,message,id}'
            )
        )
        AND (
          pending_event.event_name = ANY($5::text[])
          OR NOT EXISTS (
            SELECT 1 FROM blocked_users blocked_user
            WHERE (blocked_user.user_id = pending_event.recipient_id AND blocked_user.blocked_user_id::text = ANY(${activityUsers('pending_event')}))
               OR (blocked_user.blocked_user_id = pending_event.recipient_id AND blocked_user.user_id::text = ANY(${activityUsers('pending_event')}))
          )
        )
      ORDER BY pending_event.event_phase ASC, pending_event.event_sequence ASC
      LIMIT $2
    `, [userId, limit, phase, deviceId, [...CHAT_STATE_EVENTS]])
    let waitingForBase = false
    if (phase === 'commands' && !rows.length) {
      const { rows: baseRows } = await pool.query(`
        SELECT 1
        WHERE EXISTS (
          SELECT 1 FROM pending_chat_events
          WHERE recipient_id = $1 AND recipient_device_id = $2 AND event_phase = 0
        ) OR EXISTS (
          SELECT 1 FROM pending_messages
          WHERE toUser = $1::text AND recipient_device_id = $2
        ) OR EXISTS (
          SELECT 1
          FROM pending_chat_events command_event
          JOIN pending_messages message
            ON message.touser = command_event.recipient_id::text
           AND message.id = COALESCE(
             command_event.payload->>'message_id',
             command_event.payload->>'msg_id',
             command_event.payload#>>'{value,message_id}',
             command_event.payload#>>'{message,id}',
             command_event.payload#>>'{value,message,id}'
           )
          WHERE command_event.recipient_id = $1 AND command_event.recipient_device_id = $2 AND command_event.event_phase = 1
        )
        LIMIT 1
      `, [userId, deviceId])
      waitingForBase = baseRows.length > 0
    }
    return res.json({ ok: true, events: rows, waitingForBase })
  } catch (error) {
    console.error('Could not sync pending chat activities:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not sync chat activities.' })
  }
})

router.post('/api/chat/activities/ack', VerifToken, async (req, res) => {
  const userId = getAuthenticatedUserId(req.user)
  const eventIds = req.body?.eventIds
  const requestedDeviceId = Number(req.body?.deviceId)
  const deviceId = Number.isSafeInteger(requestedDeviceId) && requestedDeviceId > 0 && requestedDeviceId <= 2_147_483_647
    ? requestedDeviceId
    : 1
  if (!Array.isArray(eventIds) || !eventIds.length || eventIds.length > 100
    || eventIds.some((id) => typeof id !== 'string' || !uuidPattern.test(id))) {
    return res.status(400).json({ ok: false, msg: 'Provide up to 100 valid activity IDs.' })
  }
  try {
    const { rowCount } = await pool.query(
      'DELETE FROM pending_chat_events WHERE recipient_id = $1 AND recipient_device_id = $3 AND id = ANY($2::uuid[])',
      [userId, eventIds, deviceId],
    )
    return res.json({ ok: true, acknowledged: rowCount })
  } catch (error) {
    console.error('Could not acknowledge synced chat activities:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not acknowledge chat activities.' })
  }
})

export default router
