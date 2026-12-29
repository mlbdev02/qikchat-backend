import { pool } from '../db/db.js'
import { enqueuePushDeliveryJobs } from './pushJobs.js'

export async function notifyChatRequest(recipientId, requestId, senderId) {
  const { rows } = await pool.query(`
    SELECT pt.token, pt.platform, pt.device_id, sender.name AS sender_name, recipient.notification_preferences
    FROM push_tokens pt
    JOIN users recipient ON recipient.id = pt.user_id
    JOIN users sender ON sender.id = $2
    WHERE pt.user_id = $1 AND pt.token_kind = 'standard' AND recipient.acc_status = 'active'
  `, [recipientId, senderId])
  if (!rows.length || rows[0].notification_preferences?.chat_requests === false) return

  await enqueuePushDeliveryJobs(rows.map(({ token, platform, device_id, sender_name }) => ({
    dedupeKey: `chat-request:${requestId}`,
    recipientId,
    deviceId: Number(device_id) || null,
    token,
    platform,
    type: 'chat_request',
    payload: { requestId, senderId, senderName: sender_name },
  })))
}
