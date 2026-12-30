import { pool } from '../db/db.js';
import { sendBubbleActivityNotification, sendBubbleCommentNotification, sendBubbleLikeNotification, sendBubbleMentionNotification } from './fcm.js';
import { deleteStoredMedia, getUploadedMediaIdentifier } from './mediaStorage.js';
import { getForegroundDeviceIds, processPushDeliveryJobs } from './pushJobs.js';

const JOB_BATCH_SIZE = 50;
const MAX_PUSH_ATTEMPTS = 8;
const CLEANUP_BATCH_SIZE = 500;
const MAX_CLEANUP_BATCHES_PER_RUN = 20;
const CLEANUP_LOCK_NAMESPACE = 1968247144;
const CLEANUP_LOCK_ID = 2;
let pushWorkerTimer;
let cleanupWorkerTimer;
let pushWorkerRunning = false;
let cleanupWorkerRunning = false;

async function claimPushJobs() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`
      SELECT id, notification_id, recipient_id, post_id, bubble_id, bubble_name, author_name, activity_count, attempts, pending_tokens
      FROM bubble_push_jobs
      WHERE sent_at IS NULL AND dead_at IS NULL
        AND available_at <= NOW()
        AND (locked_at IS NULL OR locked_at < NOW() - INTERVAL '5 minutes')
      ORDER BY available_at, created_at
      LIMIT $1
      FOR UPDATE SKIP LOCKED
    `, [JOB_BATCH_SIZE]);
    if (rows.length) {
      await client.query(
        'UPDATE bubble_push_jobs SET locked_at = NOW() WHERE id = ANY($1::uuid[])',
        [rows.map(({ id }) => id)],
      );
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

async function claimUserNotificationPushJobs() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`
      SELECT id, notification_id, recipient_id, type, bubble_id, post_id, reply_id,
             bubble_name, author_name, context, is_reply, like_count, attempts, pending_tokens
      FROM user_notification_push_jobs
      WHERE sent_at IS NULL AND dead_at IS NULL
        AND available_at <= NOW()
        AND (locked_at IS NULL OR locked_at < NOW() - INTERVAL '5 minutes')
      ORDER BY available_at, created_at
      LIMIT $1
      FOR UPDATE SKIP LOCKED
    `, [JOB_BATCH_SIZE]);
    if (rows.length) {
      await client.query(
        'UPDATE user_notification_push_jobs SET locked_at = NOW() WHERE id = ANY($1::uuid[])',
        [rows.map(({ id }) => id)],
      );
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

async function processBubbleActivityDigestJob() {
  const client = await pool.connect();
  let job = null;
  let realtimeRecipientIds = [];
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`
      SELECT bubble_id, latest_post_id, window_started_at, activity_count, attempts
      FROM bubble_activity_digest_jobs
      WHERE available_at <= NOW()
      ORDER BY available_at, created_at
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    `);
    job = rows[0] || null;
    if (!job) {
      await client.query('COMMIT');
      return;
    }

    const { rows: bubbleRows } = await client.query(`
      SELECT bubble.name AS bubble_name, latest_post.id AS latest_post_id
      FROM bubbles bubble
      JOIN LATERAL (
        SELECT post.id
        FROM bubble_posts post
        WHERE post.bubble_id = bubble.id
          AND post.notifications_on = true
          AND post.deleted_at IS NULL
          AND post.expires_at > NOW()
          AND post.created_at >= $2
        ORDER BY post.created_at DESC, post.id DESC
        LIMIT 1
      ) latest_post ON true
      WHERE bubble.id = $1 AND bubble.expires_at > NOW()
    `, [job.bubble_id, job.window_started_at]);

    if (!bubbleRows.length) {
      await client.query('DELETE FROM bubble_activity_digest_jobs WHERE bubble_id = $1', [job.bubble_id]);
      await client.query('COMMIT');
      return;
    }

    const bubble = bubbleRows[0];
    await client.query(`
      WITH author_post_counts AS MATERIALIZED (
        SELECT post.author_id, COUNT(*)::int AS activity_count
        FROM bubble_posts post
        WHERE post.bubble_id = $1
          AND post.notifications_on = true
          AND post.deleted_at IS NULL
          AND post.expires_at > NOW()
          AND post.created_at >= $2
        GROUP BY post.author_id
      ),
      total_activity AS (
        SELECT COALESCE(SUM(activity_count), 0)::int AS activity_count
        FROM author_post_counts
      ),
      blocked_pairs AS (
        SELECT blocked.user_id AS recipient_id, blocked.blocked_user_id AS author_id
        FROM blocked_users blocked
        UNION
        SELECT blocked.blocked_user_id AS recipient_id, blocked.user_id AS author_id
        FROM blocked_users blocked
      ),
      blocked_post_counts AS (
        SELECT blocked.recipient_id, SUM(author_posts.activity_count)::int AS activity_count
        FROM blocked_pairs blocked
        JOIN author_post_counts author_posts ON author_posts.author_id = blocked.author_id
        GROUP BY blocked.recipient_id
      ),
      recipient_activity AS (
        SELECT member.user_id AS recipient_id,
               (total.activity_count
                 - COALESCE(own_posts.activity_count, 0)
                 - COALESCE(blocked_posts.activity_count, 0))::int AS activity_count
        FROM bubble_members member
        JOIN users recipient ON recipient.id = member.user_id AND recipient.acc_status = 'active'
        CROSS JOIN total_activity total
        LEFT JOIN author_post_counts own_posts ON own_posts.author_id = member.user_id
        LEFT JOIN blocked_post_counts blocked_posts ON blocked_posts.recipient_id = member.user_id
        WHERE member.bubble_id = $1
          AND member.notifications_muted = false
          AND member.bubble_muted = false
      ),
      eligible_recipients AS (
        SELECT recipient_id, activity_count
        FROM recipient_activity
        WHERE activity_count > 0
      ),
      notification_rows AS (
        INSERT INTO user_notifications
          (recipient_id, type, actor_id, bubble_id, post_id, title, body, activity_count)
        SELECT eligible.recipient_id,
               'bubble_activity',
               NULL,
               $1,
               NULL,
               $3,
               CASE WHEN eligible.activity_count = 1
                 THEN 'You have 1 new activity in ' || $3 || '.'
                 ELSE 'You have ' || eligible.activity_count::text || ' new activities in ' || $3 || '.'
               END,
               eligible.activity_count
        FROM eligible_recipients eligible
        ON CONFLICT (recipient_id, bubble_id) WHERE type = 'bubble_activity' AND bubble_id IS NOT NULL DO UPDATE
        SET actor_id = NULL,
            post_id = NULL,
            title = EXCLUDED.title,
            activity_count = CASE
              WHEN user_notifications.read_at IS NULL
                THEN user_notifications.activity_count + EXCLUDED.activity_count
              ELSE EXCLUDED.activity_count
            END,
            body = CASE
              WHEN (CASE
                WHEN user_notifications.read_at IS NULL
                  THEN user_notifications.activity_count + EXCLUDED.activity_count
                ELSE EXCLUDED.activity_count
              END) = 1
                THEN 'You have 1 new activity in ' || $3 || '.'
              ELSE 'You have ' || (CASE
                WHEN user_notifications.read_at IS NULL
                  THEN user_notifications.activity_count + EXCLUDED.activity_count
                ELSE EXCLUDED.activity_count
              END)::text || ' new activities in ' || $3 || '.'
            END,
            created_at = NOW(),
            read_at = NULL
        RETURNING id, recipient_id
      )
      INSERT INTO bubble_push_jobs
        (notification_id, recipient_id, bubble_id, post_id, bubble_name, author_name, activity_count)
      SELECT notification.id,
             notification.recipient_id,
             $1,
             $4,
             $3,
             '',
             eligible.activity_count
      FROM notification_rows notification
      JOIN eligible_recipients eligible ON eligible.recipient_id = notification.recipient_id
      ON CONFLICT (recipient_id, post_id) DO UPDATE
      SET notification_id = EXCLUDED.notification_id,
          activity_count = EXCLUDED.activity_count,
          bubble_name = EXCLUDED.bubble_name,
          author_name = EXCLUDED.author_name,
          attempts = 0,
          available_at = NOW(),
          locked_at = NULL,
          sent_at = NULL,
          dead_at = NULL,
          last_error = NULL
    `, [job.bubble_id, job.window_started_at, bubble.bubble_name, bubble.latest_post_id]);

    const { rows: realtimeRecipients } = await client.query(`
      SELECT DISTINCT notification.recipient_id
      FROM user_notifications notification
      JOIN chat_devices device ON device.user_id = notification.recipient_id
      WHERE notification.type = 'bubble_activity'
        AND notification.bubble_id = $1
        AND notification.read_at IS NULL
        AND notification.created_at = transaction_timestamp()
        AND device.is_foreground = true
        AND device.foreground_updated_at >= NOW() - INTERVAL '90 seconds'
    `, [job.bubble_id]);
    realtimeRecipientIds = realtimeRecipients.map(({ recipient_id }) => String(recipient_id));

    await client.query('DELETE FROM bubble_activity_digest_jobs WHERE bubble_id = $1', [job.bubble_id]);
    await client.query('COMMIT');
    const io = globalThis.__qikchatIO;
    if (io) {
      for (const recipientId of realtimeRecipientIds) {
        io.to(recipientId).emit('bubble:notifications:changed');
      }
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (job) {
      const attempts = Number(job.attempts || 0) + 1;
      const delaySeconds = Math.min(5 * (2 ** Math.min(attempts, 10)), 3600);
      await pool.query(`
        UPDATE bubble_activity_digest_jobs
        SET attempts = $2,
            available_at = NOW() + ($3::int * INTERVAL '1 second'),
            last_error = LEFT($4, 1000)
        WHERE bubble_id = $1
      `, [job.bubble_id, attempts, delaySeconds, String(error?.message || error)]).catch((updateError) => {
        console.error('[bubble activity digest retry scheduling failed]', updateError?.message || updateError);
      });
    }
    console.error('[bubble activity digest failed]', error?.message || error);
  } finally {
    client.release();
  }
}

async function processPushJob(job) {
  try {
    const { rows: activeJobs } = await pool.query(`
      SELECT post.id
      FROM bubble_posts post
      LEFT JOIN user_notifications notification
        ON notification.id = $2 AND notification.recipient_id = $3
      JOIN bubble_members member ON member.bubble_id = post.bubble_id AND member.user_id = $3
      JOIN users recipient ON recipient.id = $3 AND recipient.acc_status = 'active'
      WHERE post.id = $1 AND post.deleted_at IS NULL AND post.expires_at > NOW()
        AND ($2 IS NULL OR (notification.id IS NOT NULL AND notification.read_at IS NULL))
        AND member.notifications_muted = false AND member.bubble_muted = false
        AND (notification.actor_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM blocked_users blocked
          WHERE (blocked.user_id = $3 AND blocked.blocked_user_id = notification.actor_id)
             OR (blocked.user_id = notification.actor_id AND blocked.blocked_user_id = $3)
        ))
    `, [job.post_id, job.notification_id, job.recipient_id]);
    if (!activeJobs.length) {
      await pool.query('UPDATE bubble_push_jobs SET sent_at = NOW(), locked_at = NULL WHERE id = $1', [job.id]);
      return;
    }
    const { rows } = await pool.query("SELECT token, platform, device_id FROM push_tokens WHERE user_id = $1 AND token_kind = 'standard'", [job.recipient_id]);
    const failedTokenSet = Array.isArray(job.pending_tokens) ? new Set(job.pending_tokens) : null;
    const foregroundDeviceIds = await getForegroundDeviceIds(job.recipient_id);
    const targets = rows
      .filter(({ token, device_id }) => !failedTokenSet || failedTokenSet.has(token))
      .filter(({ device_id }) => device_id === null || !foregroundDeviceIds.has(Number(device_id)))
      .map(({ token, platform, device_id }) => ({ token, platform, deviceId: device_id }));
    if (!targets.length) {
      await pool.query('UPDATE bubble_push_jobs SET sent_at = NOW(), locked_at = NULL, pending_tokens = ARRAY[]::text[] WHERE id = $1', [job.id]);
      return;
    }
    const result = await sendBubbleActivityNotification(targets, {
      notificationId: job.notification_id,
      bubbleId: job.bubble_id,
      postId: job.post_id,
      replyId: job.reply_id,
      bubbleName: job.bubble_name,
      authorName: job.author_name,
      activityCount: job.activity_count,
    });
    if (result?.invalidTokens?.length) {
      await pool.query('DELETE FROM push_tokens WHERE token = ANY($1::text[])', [result.invalidTokens]);
    }
    if (result?.failedCount) {
      const attempts = Number(job.attempts || 0) + 1;
      const delaySeconds = Math.min(5 * (2 ** Math.min(attempts, 10)), 3600);
      await pool.query(`
        UPDATE bubble_push_jobs
        SET attempts = $2, pending_tokens = $3::text[],
            available_at = NOW() + ($4::int * INTERVAL '1 second'),
            locked_at = NULL, dead_at = CASE WHEN $2 >= $5 THEN NOW() ELSE NULL END,
            last_error = $6
        WHERE id = $1
      `, [job.id, attempts, result.failedTokens || [], delaySeconds, MAX_PUSH_ATTEMPTS,
        `${result.failedCount} push delivery attempt(s) failed.`]);
      return;
    }
    await pool.query(
      'UPDATE bubble_push_jobs SET sent_at = NOW(), locked_at = NULL, pending_tokens = ARRAY[]::text[], last_error = NULL WHERE id = $1',
      [job.id],
    );
  } catch (error) {
    const attempts = Number(job.attempts || 0) + 1;
    const delaySeconds = Math.min(5 * (2 ** Math.min(attempts, 10)), 3600);
    await pool.query(`
      UPDATE bubble_push_jobs
      SET attempts = $2,
          available_at = NOW() + ($3::int * INTERVAL '1 second'),
          locked_at = NULL,
          dead_at = CASE WHEN $2 >= $4 THEN NOW() ELSE NULL END,
          last_error = LEFT($5, 1000)
      WHERE id = $1
    `, [job.id, attempts, delaySeconds, MAX_PUSH_ATTEMPTS, String(error?.message || error)]);
    console.error('[bubble push delivery failed]', job.id, error?.message || error);
  }
}

async function processUserNotificationPushJob(job) {
  try {
    const { rows: currentJobs } = await pool.query(`
      SELECT job.*,
             notification.read_at,
             notification.actor_id,
             (post.deleted_at IS NULL AND post.expires_at > NOW()) AS post_active,
             LOWER(COALESCE(recipient.notification_preferences->>
               CASE
                 WHEN job.type = 'bubble_mention' THEN 'mentions_tags'
                 WHEN job.type = 'bubble_like' THEN 'likes'
                 ELSE 'comments'
               END,
               'true')) <> 'false' AS preference_enabled,
             EXISTS (
               SELECT 1 FROM bubbles bubble
               WHERE bubble.id = job.bubble_id
                 AND (bubble.owner_id = job.recipient_id OR EXISTS (
                   SELECT 1 FROM bubble_members active_member
                   WHERE active_member.bubble_id = job.bubble_id AND active_member.user_id = job.recipient_id
                 ))
             ) AND NOT EXISTS (
               SELECT 1 FROM bubble_members muted_member
               WHERE muted_member.bubble_id = job.bubble_id AND muted_member.user_id = job.recipient_id
                 AND (muted_member.notifications_muted OR muted_member.bubble_muted)
             ) AS bubble_enabled
      FROM user_notification_push_jobs job
      JOIN user_notifications notification ON notification.id = job.notification_id
      JOIN users recipient ON recipient.id = job.recipient_id
      JOIN bubble_posts post ON post.id = job.post_id
      WHERE job.id = $1 AND recipient.acc_status = 'active'
    `, [job.id]);
    const currentJob = currentJobs[0];
    if (!currentJob) {
      await pool.query('UPDATE user_notification_push_jobs SET sent_at = NOW(), locked_at = NULL WHERE id = $1', [job.id]);
      return;
    }
    const { rows: blockedRows } = currentJob.actor_id
      ? await pool.query(`
          SELECT 1 FROM blocked_users
          WHERE (user_id = $1 AND blocked_user_id = $2)
             OR (user_id = $2 AND blocked_user_id = $1)
          LIMIT 1
        `, [job.recipient_id, currentJob.actor_id])
      : { rows: [] }
    if (currentJob.read_at || !currentJob.preference_enabled || !currentJob.post_active
      || !currentJob.bubble_enabled || blockedRows.length) {
      await pool.query(
        'UPDATE user_notification_push_jobs SET sent_at = NOW(), locked_at = NULL, pending_tokens = ARRAY[]::text[] WHERE id = $1',
        [job.id],
      );
      return;
    }
    const { rows: targets } = await pool.query(
      "SELECT token, platform, device_id FROM push_tokens WHERE user_id = $1 AND token_kind = 'standard'",
      [job.recipient_id],
    );
    const notification = {
      notificationId: job.notification_id,
      bubbleId: job.bubble_id,
      postId: job.post_id,
      replyId: job.reply_id,
      bubbleName: job.bubble_name,
      authorName: job.author_name,
      context: job.context,
      isReply: job.is_reply,
      likeCount: job.like_count,
    };
    const failedTokenSet = Array.isArray(job.pending_tokens) ? new Set(job.pending_tokens) : null;
    const foregroundDeviceIds = await getForegroundDeviceIds(job.recipient_id);
    const pushTargets = targets
      .filter(({ token }) => !failedTokenSet || failedTokenSet.has(token))
      .filter(({ device_id }) => device_id === null || !foregroundDeviceIds.has(Number(device_id)))
      .map(({ token, platform, device_id }) => ({ token, platform, deviceId: device_id }));
    if (!pushTargets.length) {
      await pool.query('UPDATE user_notification_push_jobs SET sent_at = NOW(), locked_at = NULL, pending_tokens = ARRAY[]::text[] WHERE id = $1', [job.id]);
      return;
    }
    const result = job.type === 'bubble_comment'
      ? await sendBubbleCommentNotification(pushTargets, notification)
      : job.type === 'bubble_like'
        ? await sendBubbleLikeNotification(pushTargets, notification)
        : await sendBubbleMentionNotification(pushTargets, notification);
    if (result?.invalidTokens?.length) {
      await pool.query('DELETE FROM push_tokens WHERE token = ANY($1::text[])', [result.invalidTokens]);
    }
    if (result?.failedCount) {
      const attempts = Number(job.attempts || 0) + 1;
      const delaySeconds = Math.min(5 * (2 ** Math.min(attempts, 10)), 3600);
      await pool.query(`
        UPDATE user_notification_push_jobs
        SET attempts = $2, pending_tokens = $3::text[],
            available_at = NOW() + ($4::int * INTERVAL '1 second'),
            locked_at = NULL, dead_at = CASE WHEN $2 >= $5 THEN NOW() ELSE NULL END,
            last_error = $6
        WHERE id = $1
      `, [job.id, attempts, result.failedTokens || [], delaySeconds, MAX_PUSH_ATTEMPTS,
        `${result.failedCount} push delivery attempt(s) failed.`]);
      return;
    }
    await pool.query(
      'UPDATE user_notification_push_jobs SET sent_at = NOW(), locked_at = NULL, pending_tokens = ARRAY[]::text[], last_error = NULL WHERE id = $1',
      [job.id],
    );
  } catch (error) {
    const attempts = Number(job.attempts || 0) + 1;
    const delaySeconds = Math.min(5 * (2 ** Math.min(attempts, 10)), 3600);
    await pool.query(`
      UPDATE user_notification_push_jobs
      SET attempts = $2,
          available_at = NOW() + ($3::int * INTERVAL '1 second'),
          locked_at = NULL,
          dead_at = CASE WHEN $2 >= $4 THEN NOW() ELSE NULL END,
          last_error = LEFT($5, 1000)
      WHERE id = $1
    `, [job.id, attempts, delaySeconds, MAX_PUSH_ATTEMPTS, String(error?.message || error)]);
    console.error('[user notification push delivery failed]', job.id, error?.message || error);
  }
}

export async function processBubblePushJobs() {
  if (pushWorkerRunning) return;
  pushWorkerRunning = true;
  try {
    await processBubbleActivityDigestJob();
    await processPushDeliveryJobs();
    const [jobs, userNotificationJobs] = await Promise.all([
      claimPushJobs(),
      claimUserNotificationPushJobs(),
    ]);
    const pendingJobs = [
      ...jobs.map((job) => ({ kind: 'activity', job })),
      ...userNotificationJobs.map((job) => ({ kind: 'user_notification', job })),
    ];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(5, pendingJobs.length) }, async () => {
      while (next < pendingJobs.length) {
        const { kind, job } = pendingJobs[next++];
        if (kind === 'user_notification') await processUserNotificationPushJob(job);
        else await processPushJob(job);
      }
    }));
  } catch (error) {
    console.error('[bubble push worker error]', error?.message || error);
  } finally {
    pushWorkerRunning = false;
  }
}

function getUploadedFilename(url) {
  return getUploadedMediaIdentifier(url);
}

function collectAttachmentFiles(values, filenames) {
  for (const value of values || []) {
    const attachments = Array.isArray(value) ? value : [value];
    for (const attachment of attachments) {
      const filename = getUploadedFilename(typeof attachment === 'string' ? attachment : attachment?.url);
      if (filename) filenames.add(filename);
    }
  }
}

async function expireBubblePollMetadata() {
  let ended = 0;
  while (true) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(`
        SELECT poll.post_id,
          CASE WHEN poll.expires_at IS NOT NULL AND poll.expires_at <= NOW()
            THEN 'expiry' ELSE 'inactivity' END AS end_reason
        FROM bubble_post_polls poll
        JOIN bubble_posts bp ON bp.id = poll.post_id
        WHERE (poll.expires_at IS NOT NULL AND poll.expires_at <= NOW())
           OR poll.updated_at <= NOW() - INTERVAL '14 days'
        ORDER BY LEAST(COALESCE(poll.expires_at, poll.updated_at + INTERVAL '14 days'), poll.updated_at + INTERVAL '14 days'), poll.post_id
        LIMIT 100
        FOR UPDATE OF poll SKIP LOCKED
      `);
      if (!rows.length) {
        await client.query('COMMIT');
        break;
      }
      const postIds = rows.map(({ post_id }) => post_id);
      const endReasons = rows.map(({ end_reason }) => end_reason);
      await client.query(`
        UPDATE bubble_posts bp
        SET poll_ended_reason = stale.end_reason,
            expires_at = NOW() + INTERVAL '48 hours'
        FROM unnest($1::uuid[], $2::text[]) AS stale(post_id, end_reason)
        WHERE bp.id = stale.post_id
      `, [postIds, endReasons]);
      await client.query('DELETE FROM bubble_post_polls WHERE post_id = ANY($1::uuid[])', [postIds]);
      await client.query('COMMIT');
      ended += rows.length;
      if (rows.length < 100) break;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  return ended;
}

async function removeUnreferencedExpiredMedia(filenames) {
  if (!filenames.size) return;
  const candidates = [...filenames];
  if (!candidates.length) return;
  const { rows } = await pool.query(`
    SELECT candidate.filename
    FROM unnest($1::text[]) AS candidate(filename)
    WHERE EXISTS (SELECT 1 FROM users u WHERE u.avatar LIKE '%/' || candidate.filename)
       OR EXISTS (SELECT 1 FROM chats c WHERE c.avatar LIKE '%/' || candidate.filename)
       OR EXISTS (
         SELECT 1 FROM bubbles b WHERE b.expires_at > NOW()
           AND (b.icon_url LIKE '%/' || candidate.filename OR b.cover_url LIKE '%/' || candidate.filename)
       )
       OR EXISTS (
         SELECT 1 FROM bubble_posts bp WHERE bp.deleted_at IS NULL AND bp.expires_at > NOW()
           AND bp.attachments::text LIKE '%' || candidate.filename || '%'
       )
       OR EXISTS (
         SELECT 1 FROM bubble_post_replies reply
         JOIN bubble_posts bp ON bp.id = reply.post_id
         WHERE reply.deleted_at IS NULL AND bp.deleted_at IS NULL AND bp.expires_at > NOW()
           AND reply.attachment::text LIKE '%' || candidate.filename || '%'
       )
       OR EXISTS (
         SELECT 1 FROM group_change_requests change_request
         WHERE change_request.status = 'pending'
           AND change_request.payload::text LIKE '%' || candidate.filename || '%'
       )
       OR EXISTS (SELECT 1 FROM message_media_refs ref WHERE ref.filename = candidate.filename)
       OR EXISTS (
         SELECT 1 FROM pending_messages pending
         WHERE POSITION(candidate.filename IN COALESCE(pending.attachments::text, '') || COALESCE(pending.content_url, '')) > 0
       )
  `, [candidates]);
  const referenced = new Set(rows.map(({ filename }) => filename));
  const disposable = candidates.filter(filename => !referenced.has(filename));
  const deleted = await Promise.all(disposable.map(async filename => {
    try {
      await deleteStoredMedia(filename);
      return filename;
    } catch (error) {
      console.error('[bubble media cleanup error]', filename, error?.message || error);
      return null;
    }
  }));
  const deletedIdentifiers = deleted.filter(Boolean);
  if (deletedIdentifiers.length) await pool.query('DELETE FROM uploaded_media WHERE filename = ANY($1::text[])', [deletedIdentifiers]);
}

async function purgeExpiredRows() {
  await expireBubblePollMetadata();
  let removed = 0;
  const expiredMedia = new Set();
  let batches = 0;
  while (batches < MAX_CLEANUP_BATCHES_PER_RUN) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(`
        SELECT id, attachments FROM bubble_posts
        WHERE expires_at <= NOW() OR deleted_at <= NOW() - INTERVAL '7 days'
        ORDER BY LEAST(expires_at, COALESCE(deleted_at, expires_at))
        LIMIT $1
        FOR UPDATE SKIP LOCKED
      `, [CLEANUP_BATCH_SIZE]);
      if (!rows.length) {
        await client.query('COMMIT');
        break;
      }
      const postIds = rows.map(({ id }) => id);
      collectAttachmentFiles(rows.map(({ attachments }) => attachments), expiredMedia);
      const { rows: replyRows } = await client.query(
        'SELECT attachment FROM bubble_post_replies WHERE post_id = ANY($1::uuid[]) AND attachment IS NOT NULL',
        [postIds],
      );
      collectAttachmentFiles(replyRows.map(({ attachment }) => attachment), expiredMedia);
      const result = await client.query('DELETE FROM bubble_posts WHERE id = ANY($1::uuid[])', [postIds]);
      removed += result.rowCount || 0;
      await client.query('COMMIT');
      batches += 1;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  batches = 0;
  while (batches < MAX_CLEANUP_BATCHES_PER_RUN) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(`
        SELECT id, icon_url, cover_url FROM bubbles
        WHERE expires_at <= NOW()
        ORDER BY expires_at
        LIMIT $1
        FOR UPDATE SKIP LOCKED
      `, [CLEANUP_BATCH_SIZE]);
      if (!rows.length) {
        await client.query('COMMIT');
        break;
      }
      const bubbleIds = rows.map(({ id }) => id);
      for (const bubble of rows) collectAttachmentFiles([bubble.icon_url, bubble.cover_url], expiredMedia);
      const { rows: postRows } = await client.query(
        'SELECT attachments FROM bubble_posts WHERE bubble_id = ANY($1::uuid[])',
        [bubbleIds],
      );
      collectAttachmentFiles(postRows.map(({ attachments }) => attachments), expiredMedia);
      const { rows: replyRows } = await client.query(`
        SELECT reply.attachment
        FROM bubble_post_replies reply
        JOIN bubble_posts bp ON bp.id = reply.post_id
        WHERE bp.bubble_id = ANY($1::uuid[]) AND reply.attachment IS NOT NULL
      `, [bubbleIds]);
      collectAttachmentFiles(replyRows.map(({ attachment }) => attachment), expiredMedia);
      const result = await client.query('DELETE FROM bubbles WHERE id = ANY($1::uuid[])', [bubbleIds]);
      removed += result.rowCount || 0;
      await client.query('COMMIT');
      batches += 1;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  await removeUnreferencedExpiredMedia(expiredMedia);
  return removed;
}

export async function cleanupExpiredBubbleData() {
  if (cleanupWorkerRunning) return;
  cleanupWorkerRunning = true;
  let lockClient;
  let lockAcquired = false;
  try {
    lockClient = await pool.connect();
    const { rows } = await lockClient.query(
      'SELECT pg_try_advisory_lock($1, $2) AS locked',
      [CLEANUP_LOCK_NAMESPACE, CLEANUP_LOCK_ID],
    );
    lockAcquired = Boolean(rows[0]?.locked);
    if (!lockAcquired) return;
    const removed = await purgeExpiredRows();
    if (removed) console.info(`[bubble cleanup] purged ${removed} expired post/bubble records`);
    if (typeof globalThis.__qikchatCleanupUploads === 'function') {
      await globalThis.__qikchatCleanupUploads();
    }
  } catch (error) {
    console.error('[bubble cleanup error]', error?.message || error);
  } finally {
    if (lockClient && lockAcquired) {
      await lockClient.query('SELECT pg_advisory_unlock($1, $2)', [CLEANUP_LOCK_NAMESPACE, CLEANUP_LOCK_ID])
        .catch(() => undefined);
    }
    lockClient?.release();
    cleanupWorkerRunning = false;
  }
}

export function startBubbleWorkers() {
  if (!pushWorkerTimer) {
    void processBubblePushJobs();
    pushWorkerTimer = setInterval(() => void processBubblePushJobs(), 1500);
    pushWorkerTimer.unref?.();
  }
  if (!cleanupWorkerTimer) {
    void cleanupExpiredBubbleData();
    cleanupWorkerTimer = setInterval(() => void cleanupExpiredBubbleData(), 60 * 60 * 1000);
    cleanupWorkerTimer.unref?.();
  }
}
