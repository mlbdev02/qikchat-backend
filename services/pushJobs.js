import { pool } from '../db/db.js';
import { sendChatNotification, sendChatRequestNotification } from './fcm.js';

const MAX_ATTEMPTS = 8;
const BATCH_SIZE = 50;
let processing = false;

export async function enqueuePushDeliveryJobs(jobs) {
  for (const job of jobs) {
    await pool.query(`
      INSERT INTO push_delivery_jobs
        (dedupe_key, recipient_id, device_id, token, platform, type, payload)
      VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
      ON CONFLICT (dedupe_key, token) DO NOTHING
    `, [job.dedupeKey, job.recipientId, job.deviceId || null, job.token, job.platform, job.type, JSON.stringify(job.payload)]);
  }
}

export async function getForegroundDeviceIds(userId) {
  const { rows } = await pool.query(`
    SELECT device_id
    FROM chat_devices
    WHERE user_id = $1 AND is_foreground = true
      AND foreground_updated_at >= NOW() - INTERVAL '90 seconds'
  `, [userId]);
  return new Set(rows.map(({ device_id }) => Number(device_id)));
}

async function claimJobs() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`
      SELECT id, dedupe_key, recipient_id, device_id, token, platform, type, payload, attempts
      FROM push_delivery_jobs
      WHERE sent_at IS NULL AND dead_at IS NULL
        AND available_at <= NOW()
        AND (locked_at IS NULL OR locked_at < NOW() - INTERVAL '5 minutes')
      ORDER BY available_at, created_at
      LIMIT $1
      FOR UPDATE SKIP LOCKED
    `, [BATCH_SIZE]);
    if (rows.length) {
      await client.query('UPDATE push_delivery_jobs SET locked_at = NOW() WHERE id = ANY($1::uuid[])', [rows.map(({ id }) => id)]);
    }
    await client.query('COMMIT');
    return rows;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function finishJob(id) {
  await pool.query('UPDATE push_delivery_jobs SET sent_at = NOW(), locked_at = NULL, last_error = NULL WHERE id = $1', [id]);
}

async function processJob(job) {
  try {
    const foregroundDeviceIds = await getForegroundDeviceIds(job.recipient_id);
    if (job.device_id !== null && job.device_id !== undefined
      && Number.isSafeInteger(Number(job.device_id)) && foregroundDeviceIds.has(Number(job.device_id))) {
      await finishJob(job.id);
      return;
    }

    const { rows: tokenRows } = await pool.query(
      'SELECT 1 FROM push_tokens WHERE user_id = $1 AND token = $2 AND token_kind = \'standard\' LIMIT 1',
      [job.recipient_id, job.token],
    );
    if (!tokenRows.length) {
      if (job.device_id !== null && job.device_id !== undefined) {
        const { rows: currentDeviceTokens } = await pool.query(`
          SELECT token, platform, device_id
          FROM push_tokens
          WHERE user_id = $1 AND device_id = $2 AND token_kind = 'standard'
        `, [job.recipient_id, job.device_id])
        if (currentDeviceTokens.length) {
          await enqueuePushDeliveryJobs(currentDeviceTokens.map(({ token, platform, device_id }) => ({
            dedupeKey: job.dedupe_key,
            recipientId: job.recipient_id,
            deviceId: device_id,
            token,
            platform,
            type: job.type,
            payload: job.payload,
          })))
        }
      }
      await finishJob(job.id);
      return;
    }

    const { rows: recipientRows } = await pool.query(
      'SELECT notification_preferences FROM users WHERE id = $1 AND acc_status = \'active\'',
      [job.recipient_id],
    );
    const preferences = recipientRows[0]?.notification_preferences || {};
    if (!recipientRows.length
      || (job.type === 'chat_request' && preferences.chat_requests === false)) {
      await finishJob(job.id);
      return;
    }

    if (job.type === 'message' && job.payload?.chatId) {
      const { rows: chatRows } = await pool.query(`
        SELECT 1
        FROM chats chat
        JOIN chat_members member ON member.chat_id = chat.id AND member.user_id = $1
        WHERE chat.id = $2 AND chat.destructed_at IS NULL
        LIMIT 1
      `, [job.recipient_id, job.payload.chatId])
      if (!chatRows.length) {
        await finishJob(job.id)
        return
      }

      const { rows: muteRows } = await pool.query(
        'SELECT muted FROM chat_preferences WHERE user_id = $1 AND chat_id = $2',
        [job.recipient_id, job.payload.chatId],
      );
      if (muteRows[0]?.muted) {
        await finishJob(job.id);
        return;
      }

      if (job.payload.fromUser) {
        const { rows: blockedRows } = await pool.query(`
          SELECT 1 FROM blocked_users
          WHERE (user_id = $1 AND blocked_user_id = $2)
             OR (user_id = $2 AND blocked_user_id = $1)
          LIMIT 1
        `, [job.recipient_id, job.payload.fromUser])
        if (blockedRows.length) {
          await finishJob(job.id)
          return
        }
      }
    }

    if (job.type === 'chat_request') {
      const { rows: activeRequests } = await pool.query(`
        SELECT 1 FROM chat_requests
        WHERE id = $1 AND receiver_id = $2 AND expires_at > NOW()
        LIMIT 1
      `, [job.payload?.requestId, job.recipient_id])
      if (!activeRequests.length) {
        await finishJob(job.id)
        return
      }
    }

    const target = [{ token: job.token, platform: job.platform, deviceId: job.device_id }];
    const result = job.type === 'message'
      ? await sendChatNotification(target, { ...job.payload, messagePreviewsEnabled: preferences.message_previews === true })
      : await sendChatRequestNotification(target, job.payload);
    if (result?.invalidTokens?.length) {
      await pool.query('DELETE FROM push_tokens WHERE token = ANY($1::text[])', [result.invalidTokens]);
    }
    if (result?.failedCount) throw new Error('Push delivery failed for this device.');
    await finishJob(job.id);
  } catch (error) {
    const attempts = Number(job.attempts || 0) + 1;
    const delaySeconds = Math.min(5 * (2 ** Math.min(attempts, 10)), 3600);
    await pool.query(`
      UPDATE push_delivery_jobs
      SET attempts = $2,
          available_at = NOW() + ($3::int * INTERVAL '1 second'),
          locked_at = NULL,
          dead_at = CASE WHEN $2 >= $4 THEN NOW() ELSE NULL END,
          last_error = LEFT($5, 1000)
      WHERE id = $1
    `, [job.id, attempts, delaySeconds, MAX_ATTEMPTS, String(error?.message || error)]);
    console.error('[push delivery failed]', { jobId: job.id, type: job.type, error: error?.message || error });
  }
}

export async function processPushDeliveryJobs() {
  if (processing) return;
  processing = true;
  try {
    const jobs = await claimJobs();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(5, jobs.length) }, async () => {
      while (next < jobs.length) await processJob(jobs[next++]);
    }));
  } catch (error) {
    console.error('[push delivery worker error]', error?.message || error);
  } finally {
    processing = false;
  }
}
