import { Router } from 'express';
import { createHmac } from 'node:crypto';
import bcrypt from 'bcryptjs';
import VerifToken from '../security/VerifJwt.js';
import { pool } from '../db/db.js';
import { verificationRateLimit } from '../middleware/rateLimit.js';
import { sendBubbleReportNotification } from '../services/fcm.js';
import { sendBubbleReportToDeveloper } from '../services/bubbleReports.js';
import { deleteStoredMediaBatch, getUploadedMediaIdentifier } from '../services/mediaStorage.js';
import { uploadedMediaIsReferenced } from '../services/mediaReferences.js';

const router = Router();
const MAX_PAGE_SIZE = 50;
const MAX_ATTACHMENTS = 10;
const POLL_INACTIVITY_DAYS = 14;
const POLL_END_DISPLAY_HOURS = 48;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const getUserId = (user) => typeof user === 'string' ? user : user?.id || user?.user_id || user?.sub;

const normalizeTags = (tags) => {
  if (!Array.isArray(tags)) return [];
  return [...new Set(tags
    .filter((tag) => typeof tag === 'string')
    .map((tag) => tag.trim().replace(/^#/, '').slice(0, 30))
    .filter(Boolean))].slice(0, 8);
};

const parseAttachments = (attachments) => {
  if (!Array.isArray(attachments) || attachments.length > MAX_ATTACHMENTS) {
    throw new Error(`Choose no more than ${MAX_ATTACHMENTS} attachments.`);
  }
  return attachments.map((attachment) => {
    if (!attachment || typeof attachment !== 'object') throw new Error('Invalid attachment.');
    const type = attachment.type;
    const url = attachment.url;
    if (!['image', 'video', 'sticker', 'gif'].includes(type) || typeof url !== 'string' || url.length > 2048) {
      throw new Error('Invalid attachment.');
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new Error('Invalid attachment URL.');
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('Invalid attachment URL.');
    return {
      type,
      url,
      preview: typeof attachment.preview === 'string' ? attachment.preview.slice(0, 2048) : undefined,
      width: Number.isFinite(Number(attachment.width)) ? Number(attachment.width) : undefined,
      height: Number.isFinite(Number(attachment.height)) ? Number(attachment.height) : undefined,
      mimeType: typeof attachment.mimeType === 'string' ? attachment.mimeType.slice(0, 100) : undefined,
      duration: Number.isFinite(Number(attachment.duration)) ? Number(attachment.duration) : undefined,
      filename: typeof attachment.filename === 'string' ? attachment.filename.slice(0, 255) : undefined,
    };
  });
};

const parsePollData = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Add a valid poll question and options.');
  const question = typeof value.question === 'string' ? value.question.trim() : '';
  const options = Array.isArray(value.options) ? value.options.map((option) => typeof option === 'string' ? option.trim() : '') : [];
  if (!question || question.length > 200) throw new Error('Keep the poll question between 1 and 200 characters.');
  if (options.length < 2 || options.length > 8 || options.some((option) => !option || option.length > 120)) {
    throw new Error('A poll needs two to eight options, each no longer than 120 characters.');
  }
  if (new Set(options.map((option) => option.toLocaleLowerCase())).size !== options.length) {
    throw new Error('Poll options must be unique.');
  }
  const settings = value.settings && typeof value.settings === 'object' ? value.settings : {};
  const expiresAt = settings.expiresAt == null ? null : Number(settings.expiresAt);
  if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || !Number.isFinite(new Date(expiresAt).getTime()) || expiresAt <= Date.now())) {
    throw new Error('Poll expiration must be in the future.');
  }
  return {
    question,
    options,
    settings: {
      allowMultipleOptions: settings.allowMultipleOptions === true,
      anonymousVoting: settings.anonymousVoting === true,
      expiresAt,
    },
  };
};

const getPollVoterKey = (postId, userId, anonymousVoting) => anonymousVoting
  ? `anon_${createHmac('sha256', process.env.JWT_SECRET).update(`${postId}:${userId}`).digest('hex')}`
  : String(userId);

const attachBubblePollStates = async (posts, userId, client = pool) => {
  const pollIds = posts.filter((post) => post.post_type === 'poll').map((post) => String(post.id));
  if (!pollIds.length) return posts;
  const anonymousKeys = pollIds.map((postId) => getPollVoterKey(postId, userId, true));
  const { rows } = await client.query(`
    SELECT poll.post_id, poll.option_count, poll.expires_at,
      (poll.expires_at IS NOT NULL AND poll.expires_at <= NOW()) AS expired,
      (poll.updated_at <= NOW() - INTERVAL '14 days') AS inactive,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object('option_index', counts.option_index, 'count', counts.vote_count)
                         ORDER BY counts.option_index)
        FROM (
          SELECT selected.option_index, COUNT(*)::int AS vote_count
          FROM bubble_post_poll_votes vote
          CROSS JOIN LATERAL unnest(vote.option_indices) AS selected(option_index)
          WHERE vote.post_id = poll.post_id
          GROUP BY selected.option_index
        ) counts
      ), '[]'::jsonb) AS option_counts,
      COALESCE((
        SELECT COUNT(*)::int FROM bubble_post_poll_votes vote WHERE vote.post_id = poll.post_id
      ), 0) AS total_votes,
      COALESCE((
        SELECT vote.option_indices
        FROM bubble_post_poll_votes vote
        WHERE vote.post_id = poll.post_id
          AND ((poll.anonymous_voting AND vote.voter_key = ANY($2::text[]))
            OR (NOT poll.anonymous_voting AND vote.voter_id = $3::uuid))
        LIMIT 1
      ), ARRAY[]::SMALLINT[]) AS my_vote
    FROM bubble_post_polls poll
    WHERE poll.post_id = ANY($1::uuid[])
  `, [pollIds, anonymousKeys, userId]);
  const stateByPostId = new Map(rows.map((row) => {
    const countsByOption = new Map((row.option_counts || []).map((item) => [Number(item.option_index), Number(item.count)]));
    return [String(row.post_id), {
      counts: Array.from({ length: Number(row.option_count) }, (_, index) => countsByOption.get(index) || 0),
      total_votes: Number(row.total_votes) || 0,
      my_vote: Array.isArray(row.my_vote) ? row.my_vote.map(Number) : [],
      expires_at: row.expires_at ? new Date(row.expires_at).toISOString() : null,
      ended_reason: row.expired ? 'expiry' : row.inactive ? 'inactivity' : null,
    }];
  }));
  return posts.map((post) => post.post_type === 'poll'
    ? { ...post, poll_state: stateByPostId.get(String(post.id)) || null }
    : post);
};

const ensureMediaOwnership = async (attachments, userId) => {
  const uploadedFilenames = attachments
    .filter(({ type }) => type === 'image' || type === 'video')
    .map(({ url }) => {
      const filename = getUploadedMediaIdentifier(url);
      if (!filename) throw new Error('Uploaded media URL is invalid.');
      return filename;
    });
  if (!uploadedFilenames.length) return;
  const { rows } = await pool.query(
    'SELECT filename FROM uploaded_media WHERE owner_id = $1 AND filename = ANY($2::text[])',
    [userId, uploadedFilenames],
  );
  if (new Set(rows.map(({ filename }) => filename)).size !== new Set(uploadedFilenames).size) {
    throw new Error('One or more media files are not owned by this account.');
  }
};

const bubbleSelect = `
  SELECT b.id, b.name, b.description, b.tags, b.created_at, b.expires_at, b.visibility, b.icon_url, b.cover_url,
         b.post_permission,
         u.name AS creator_name, u.qiktag AS creator_qiktag, u.avatar AS creator_avatar,
         (SELECT COUNT(*)::int FROM bubble_members member_count_row WHERE member_count_row.bubble_id = b.id) AS member_count,
         (SELECT COUNT(*)::int FROM bubble_posts post_count_row
          WHERE post_count_row.bubble_id = b.id AND post_count_row.deleted_at IS NULL AND post_count_row.expires_at > NOW()) AS post_count,
         (b.owner_id = $1::uuid OR EXISTS (
           SELECT 1 FROM bubble_members current_member
           WHERE current_member.bubble_id = b.id AND current_member.user_id = $1::uuid
         )) AS is_member,
         (b.owner_id = $1::uuid) AS is_owner,
         COALESCE(
           (SELECT current_member.role FROM bubble_members current_member
            WHERE current_member.bubble_id = b.id AND current_member.user_id = $1::uuid),
           CASE WHEN b.owner_id = $1::uuid THEN 'owner' ELSE NULL END
         ) AS role,
         COALESCE((SELECT current_member.notifications_muted FROM bubble_members current_member
                   WHERE current_member.bubble_id = b.id AND current_member.user_id = $1::uuid), false) AS notifications_muted,
         COALESCE((SELECT current_member.crossfeed_muted FROM bubble_members current_member
                   WHERE current_member.bubble_id = b.id AND current_member.user_id = $1::uuid), false) AS crossfeed_muted,
         COALESCE((SELECT current_member.bubble_muted FROM bubble_members current_member
                   WHERE current_member.bubble_id = b.id AND current_member.user_id = $1::uuid), false) AS bubble_muted
  FROM bubbles b
  JOIN users u ON u.id = b.owner_id
`;

const getBubble = async (bubbleId, userId, client = pool) => {
  const { rows } = await client.query(`
    ${bubbleSelect}
    WHERE b.id = $2 AND b.expires_at > NOW()
        AND NOT EXISTS (
          SELECT 1 FROM bubble_user_sanctions sanction
          WHERE sanction.bubble_id = b.id AND sanction.user_id = $1::uuid
            AND sanction.action = 'banned'
        )
      AND (b.visibility = 'public' OR b.owner_id = $1::uuid OR EXISTS (
        SELECT 1 FROM bubble_members access_member
        WHERE access_member.bubble_id = b.id AND access_member.user_id = $1::uuid
      ))
  `, [userId, bubbleId]);
  return rows[0] || null;
};

const isBubbleManager = async (bubbleId, userId, roles = ['owner', 'admin', 'moderator']) => {
  const { rows } = await pool.query(`
    SELECT 1
    FROM bubbles b
    LEFT JOIN bubble_members bm ON bm.bubble_id = b.id AND bm.user_id = $2
    WHERE b.id = $1 AND b.expires_at > NOW()
      AND (b.owner_id = $2 OR bm.role = ANY($3::text[]))
      AND NOT EXISTS (
        SELECT 1 FROM bubble_user_sanctions sanction
        WHERE sanction.bubble_id = b.id AND sanction.user_id = $2
          AND (sanction.action = 'banned' OR sanction.expires_at > NOW())
      )
  `, [bubbleId, userId, roles]);
  return rows.length > 0;
};

const getActiveBubbleSanction = async (bubbleId, userId, client = pool) => {
  const { rows } = await client.query(`
    SELECT action, expires_at
    FROM bubble_user_sanctions
    WHERE bubble_id = $1 AND user_id = $2
      AND (action = 'banned' OR expires_at > NOW())
  `, [bubbleId, userId]);
  return rows[0] || null;
};

const getUploadedFilename = (url) => {
  const filename = getUploadedMediaIdentifier(url);
  if (!filename) throw new Error('Uploaded artwork URL is invalid.');
  return filename;
};

const cleanupUnreferencedMedia = async (attachments) => {
  const identifiers = [...new Set((Array.isArray(attachments) ? attachments : [])
    .flatMap((attachment) => typeof attachment === 'string'
      ? [attachment]
      : [attachment?.url, attachment?.preview])
    .map(getUploadedMediaIdentifier)
    .filter(Boolean))];
  if (!identifiers.length) return 0;

  const { rows } = await pool.query(`
    SELECT media.filename
    FROM unnest($1::text[]) AS media(filename)
    WHERE NOT (${uploadedMediaIsReferenced})
  `, [identifiers]);
  const candidates = rows.map(({ filename }) => filename);
  if (!candidates.length) return 0;

  const outcomes = await deleteStoredMediaBatch(candidates);
  const deleted = outcomes.filter((outcome) => outcome.ok).map((outcome) => outcome.identifier);
  if (deleted.length) {
    await pool.query('DELETE FROM uploaded_media WHERE filename = ANY($1::text[])', [deleted]);
  }
  for (const outcome of outcomes.filter((result) => !result.ok)) {
    console.error('[bubble post media cleanup error]', outcome.identifier, outcome.error?.message || outcome.error);
  }
  return outcomes.filter((outcome) => !outcome.ok).length;
};

const ensureArtworkOwnership = async (urls, userId) => {
  const filenames = urls.filter(Boolean).map(getUploadedFilename);
  if (!filenames.length) return;
  const { rows } = await pool.query(
    'SELECT filename FROM uploaded_media WHERE owner_id = $1 AND filename = ANY($2::text[])',
    [userId, filenames],
  );
  if (new Set(rows.map(({ filename }) => filename)).size !== new Set(filenames).size) {
    throw new Error('One or more artwork files are not owned by this account.');
  }
};

const routeError = (res, error, status = 400) => {
  if (error?.code === '22P02') return res.status(400).json({ ok: false, msg: 'Invalid bubble or post ID.' });
  if (error?.code === '23503') return res.status(404).json({ ok: false, msg: 'Bubble not found.' });
  if (error?.code === '23505') return res.status(409).json({ ok: false, msg: 'You already reported this bubble.' });
  console.error('[bubble api error]', error);
  return res.status(status).json({ ok: false, msg: status === 400 ? error.message : 'Bubble request failed.' });
};

const extractMentionHandles = (text) => [...new Set(
  [...String(text || '').matchAll(/(?:^|[^a-z0-9._-])@([a-z0-9._-]{3,30})/gi)]
    .map((match) => match[1].toLowerCase()),
)].slice(0, 20);

const notifyMentionedBubbleMembers = async (client, { text, authorId, bubbleId, postId, replyId, bubbleName, context }) => {
  const handles = extractMentionHandles(text);
  if (!handles.length) return;
  const { rows } = await client.query(`
    SELECT DISTINCT mentioned.id
    FROM users mentioned
    WHERE LOWER(mentioned.qiktag) = ANY($1::text[])
      AND mentioned.id <> $2
      AND mentioned.acc_status = 'active'
      AND LOWER(COALESCE(mentioned.notification_preferences->>'mentions_tags', 'true')) <> 'false'
      AND EXISTS (
        SELECT 1 FROM bubbles bubble
        WHERE bubble.id = $3 AND (
          bubble.owner_id = mentioned.id
          OR EXISTS (
            SELECT 1 FROM bubble_members member
            WHERE member.bubble_id = bubble.id AND member.user_id = mentioned.id
          )
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM bubble_members muted_member
        WHERE muted_member.bubble_id = $3 AND muted_member.user_id = mentioned.id
          AND (muted_member.notifications_muted OR muted_member.bubble_muted)
      )
      AND NOT EXISTS (
        SELECT 1 FROM blocked_users blocked
        WHERE (blocked.user_id = $2 AND blocked.blocked_user_id = mentioned.id)
           OR (blocked.user_id = mentioned.id AND blocked.blocked_user_id = $2)
      )
  `, [handles, authorId, bubbleId]);
  const recipientIds = [...new Set(rows.map(({ id }) => String(id)))];
  if (!recipientIds.length) return;
  const { rows: authorRows } = await client.query('SELECT name FROM users WHERE id = $1', [authorId]);
  const authorName = authorRows[0]?.name || 'Someone';
  const { rows: notificationRows } = await client.query(`
    INSERT INTO user_notifications
      (recipient_id, type, actor_id, bubble_id, post_id, reply_id, title, body)
    SELECT recipient_id, 'bubble_mention', $2, $3, $4, $7, $5, $6
    FROM unnest($1::uuid[]) AS mention(recipient_id)
    ON CONFLICT DO UPDATE SET
      actor_id = EXCLUDED.actor_id,
      bubble_id = EXCLUDED.bubble_id,
      reply_id = EXCLUDED.reply_id,
      title = EXCLUDED.title,
      body = EXCLUDED.body,
      created_at = NOW(),
      read_at = NULL
    RETURNING id, recipient_id
  `, [recipientIds, authorId, bubbleId, postId, bubbleName || 'Bubble', `${authorName} mentioned you in a ${context}.`, replyId || null]);
  for (const notification of notificationRows) {
    await client.query(`
      INSERT INTO user_notification_push_jobs
        (notification_id, recipient_id, type, bubble_id, post_id, reply_id, bubble_name, author_name, context)
      VALUES ($1, $2, 'bubble_mention', $3, $4, $5, $6, $7, $8)
      ON CONFLICT (notification_id) DO UPDATE SET
        attempts = 0, available_at = NOW(), locked_at = NULL, sent_at = NULL, dead_at = NULL, last_error = NULL,
        reply_id = EXCLUDED.reply_id, bubble_name = EXCLUDED.bubble_name,
        author_name = EXCLUDED.author_name, context = EXCLUDED.context
    `, [notification.id, notification.recipient_id, bubbleId, postId, replyId || null, bubbleName || 'Bubble', authorName, context]);
  }
};

const notifyCommentParticipants = async (client, {
  postId,
  bubbleId,
  postAuthorId,
  authorId,
  replyId,
  parentAuthorId,
}) => {
  const candidateIds = [...new Set([postAuthorId, parentAuthorId]
    .filter((recipientId) => recipientId && recipientId !== authorId)
    .map(String))];
  if (!candidateIds.length) return;

  const [{ rows: bubbleRows }, { rows: authorRows }, { rows: recipientRows }] = await Promise.all([
    client.query('SELECT name FROM bubbles WHERE id = $1', [bubbleId]),
    client.query('SELECT name FROM users WHERE id = $1', [authorId]),
    client.query(`
      SELECT recipient.id
      FROM users recipient
      WHERE recipient.id = ANY($1::uuid[])
        AND recipient.acc_status = 'active'
        AND LOWER(COALESCE(recipient.notification_preferences->>'comments', 'true')) <> 'false'
        AND NOT EXISTS (
          SELECT 1 FROM bubble_members muted_member
          WHERE muted_member.bubble_id = $3 AND muted_member.user_id = recipient.id
            AND (muted_member.notifications_muted OR muted_member.bubble_muted)
        )
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users blocked
          WHERE (blocked.user_id = recipient.id AND blocked.blocked_user_id = $2)
             OR (blocked.user_id = $2 AND blocked.blocked_user_id = recipient.id)
        )
    `, [candidateIds, authorId, bubbleId]),
  ]);
  const recipients = [...new Set(recipientRows.map(({ id }) => String(id)))];
  if (!recipients.length) return;

  const bubbleName = bubbleRows[0]?.name || 'Bubble';
  const authorName = authorRows[0]?.name || 'Someone';
  for (const recipientId of recipients) {
    const isReply = recipientId !== String(postAuthorId) && recipientId === String(parentAuthorId || '');
    const body = isReply ? 'replied to your comment.' : 'commented on your post.';
    const { rows: inserted } = await client.query(`
      INSERT INTO user_notifications
        (recipient_id, type, actor_id, bubble_id, post_id, reply_id, title, body)
      VALUES ($1, 'bubble_comment', $2, $3, $4, $5, $6, $7)
      ON CONFLICT DO UPDATE SET
        actor_id = EXCLUDED.actor_id,
        bubble_id = EXCLUDED.bubble_id,
        reply_id = EXCLUDED.reply_id,
        title = EXCLUDED.title,
        body = EXCLUDED.body,
        created_at = NOW(),
        read_at = NULL
      RETURNING id
    `, [recipientId, authorId, bubbleId, postId, replyId, bubbleName, body]);
    if (!inserted[0]) continue;
    await client.query(`
      INSERT INTO user_notification_push_jobs
        (notification_id, recipient_id, type, bubble_id, post_id, reply_id, bubble_name, author_name, is_reply)
      VALUES ($1, $2, 'bubble_comment', $3, $4, $5, $6, $7, $8)
      ON CONFLICT (notification_id) DO UPDATE SET
        attempts = 0, available_at = NOW(), locked_at = NULL, sent_at = NULL, dead_at = NULL, last_error = NULL,
        reply_id = EXCLUDED.reply_id, bubble_name = EXCLUDED.bubble_name,
        author_name = EXCLUDED.author_name, is_reply = EXCLUDED.is_reply
    `, [inserted[0].id, recipientId, bubbleId, postId, replyId, bubbleName, authorName, isReply]);
  }
};

router.get('/api/bubbles', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
    const tagFilter = typeof req.query.tags === 'string'
      ? [...new Set(req.query.tags.split(',').map((tag) => tag.trim().replace(/^#/, '').toLowerCase()).filter(Boolean))].slice(0, 10)
      : [];
    const onlyJoined = req.query.joined === 'true';
    const onlySuggested = req.query.suggested === 'true';
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 100);
    const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
    const cursorParts = rawCursor?.split('|') || [];
    if (rawCursor && (cursorParts.length !== 2 || !cursorParts[0] || !cursorParts[1])) {
      return res.status(400).json({ ok: false, msg: 'Invalid bubble list cursor.' });
    }
    const { rows } = await pool.query(`
      ${bubbleSelect}
      WHERE b.expires_at > NOW()
        AND NOT EXISTS (
          SELECT 1 FROM bubble_user_sanctions sanction
          WHERE sanction.bubble_id = b.id AND sanction.user_id = $1::uuid
            AND sanction.action = 'banned'
        )
        AND (b.visibility = 'public' OR b.owner_id = $1::uuid OR EXISTS (
          SELECT 1 FROM bubble_members access_member
          WHERE access_member.bubble_id = b.id AND access_member.user_id = $1::uuid
        ))
        AND ($6::boolean = false OR b.owner_id = $1::uuid OR EXISTS (
          SELECT 1 FROM bubble_members joined_member
          WHERE joined_member.bubble_id = b.id AND joined_member.user_id = $1::uuid
        ))
        AND ($8::boolean = false OR (
          b.visibility = 'public'
          AND b.owner_id <> $1::uuid
          AND NOT EXISTS (
            SELECT 1 FROM bubble_members suggested_member
            WHERE suggested_member.bubble_id = b.id AND suggested_member.user_id = $1::uuid
          )
        ))
        AND ($2 = '' OR b.name ILIKE '%' || $2 || '%' OR b.description ILIKE '%' || $2 || '%')
        AND (cardinality($7::text[]) = 0 OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(b.tags) AS bubble_tag(value)
          WHERE LOWER(bubble_tag.value) = ANY($7::text[])
        ))
        AND ($3::timestamptz IS NULL OR (b.created_at, b.id) < ($3::timestamptz, $4::uuid))
      ORDER BY b.created_at DESC, b.id DESC
      LIMIT $5
    `, [userId, search, cursorParts[0] || null, cursorParts[1] || null, limit + 1, onlyJoined, tagFilter, onlySuggested]);
    const hasMore = rows.length > limit;
    const bubbles = hasMore ? rows.slice(0, limit) : rows;
    return res.json({
      ok: true,
      bubbles,
      nextCursor: hasMore ? `${bubbles[bubbles.length - 1].created_at}|${bubbles[bubbles.length - 1].id}` : null,
    });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.get('/api/bubbles/crossfeed', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), MAX_PAGE_SIZE);
    const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
    const cursorParts = rawCursor?.split('|') || [];
    if (rawCursor && (cursorParts.length !== 2 || !cursorParts[0] || !cursorParts[1])) {
      return res.status(400).json({ ok: false, msg: 'Invalid CrossFeed cursor.' });
    }
    const { rows } = await pool.query(`
      SELECT bp.id, bp.bubble_id, bp.author_id, bp.caption, bp.post_type, bp.poll_data, bp.poll_ended_reason, bp.profile_access,
             bp.attachments, bp.created_at, bp.expires_at, b.name AS bubble_name,
             u.name AS author_name, u.qiktag AS author_qiktag, u.avatar AS author_avatar,
             COUNT(DISTINCT r.user_id)::int AS post_likes_count,
             (SELECT COUNT(*)::int FROM bubble_post_replies reply
              WHERE reply.post_id = bp.id AND reply.deleted_at IS NULL) AS reply_count,
             COALESCE(BOOL_OR(r.user_id = $1::uuid), false) AS liked_by_me,
             (SELECT reaction FROM bubble_post_reactions mine
              WHERE mine.post_id = bp.id AND mine.user_id = $1::uuid) AS my_reaction,
             COALESCE((
               SELECT jsonb_agg(jsonb_build_object('reaction', grouped.reaction, 'count', grouped.count))
               FROM (
                 SELECT reaction, COUNT(*)::int AS count
                 FROM bubble_post_reactions
                 WHERE post_id = bp.id
                 GROUP BY reaction
                 ORDER BY count DESC
                 LIMIT 5
               ) grouped
             ), '[]'::jsonb) AS reactions
      FROM bubble_posts bp
      JOIN bubbles b ON b.id = bp.bubble_id AND b.expires_at > NOW()
      JOIN bubble_members bm ON bm.bubble_id = b.id AND bm.user_id = $1::uuid
      JOIN users u ON u.id = bp.author_id
      LEFT JOIN bubble_post_reactions r ON r.post_id = bp.id
      WHERE bp.deleted_at IS NULL AND bp.expires_at > NOW()
        AND bm.crossfeed_muted = false
        AND NOT EXISTS (
          SELECT 1 FROM bubble_post_hides hidden
          WHERE hidden.user_id = $1::uuid AND hidden.post_id = bp.id
        )
        AND ($2::timestamptz IS NULL OR (bp.created_at, bp.id) < ($2::timestamptz, $3::uuid))
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users bu
          WHERE (bu.user_id = $1::uuid AND bu.blocked_user_id = bp.author_id)
             OR (bu.user_id = bp.author_id AND bu.blocked_user_id = $1::uuid)
        )
      GROUP BY bp.id, b.name, u.id
      ORDER BY bp.created_at DESC, bp.id DESC
      LIMIT $4
    `, [userId, cursorParts[0] || null, cursorParts[1] || null, limit + 1]);
    const hasMore = rows.length > limit;
    const posts = await attachBubblePollStates(hasMore ? rows.slice(0, limit) : rows, userId);
    return res.json({
      ok: true,
      posts,
      nextCursor: hasMore ? `${posts[posts.length - 1].created_at}|${posts[posts.length - 1].id}` : null,
    });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.get('/api/bubbles/discovery', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const tags = typeof req.query.tags === 'string'
      ? [...new Set(req.query.tags.split(',').map((tag) => tag.trim().replace(/^#/, '').toLowerCase()).filter(Boolean))].slice(0, 10)
      : [];
    const [joinedResult, suggestedResult] = await Promise.all([
      pool.query(`
        ${bubbleSelect}
        WHERE b.expires_at > NOW()
          AND NOT EXISTS (
            SELECT 1 FROM bubble_user_sanctions sanction
            WHERE sanction.bubble_id = b.id AND sanction.user_id = $1::uuid
              AND sanction.action = 'banned'
          )
          AND (b.owner_id = $1::uuid OR EXISTS (
            SELECT 1 FROM bubble_members member
            WHERE member.bubble_id = b.id AND member.user_id = $1::uuid
          ))
        ORDER BY b.created_at DESC, b.id DESC
        LIMIT 10
      `, [userId]),
      pool.query(`
        ${bubbleSelect}
        WHERE b.expires_at > NOW() AND b.visibility = 'public'
          AND NOT EXISTS (
            SELECT 1 FROM bubble_user_sanctions sanction
            WHERE sanction.bubble_id = b.id AND sanction.user_id = $1::uuid
              AND sanction.action = 'banned'
          )
          AND NOT (b.owner_id = $1::uuid OR EXISTS (
            SELECT 1 FROM bubble_members member
            WHERE member.bubble_id = b.id AND member.user_id = $1::uuid
          ))
        ORDER BY
          CASE
            WHEN cardinality($2::text[]) > 0 AND EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(b.tags) AS bubble_tag(value)
              WHERE LOWER(bubble_tag.value) = ANY($2::text[])
            ) THEN 0
            ELSE 1
          END,
          CASE
            WHEN cardinality($2::text[]) = 0 OR NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(b.tags) AS bubble_tag(value)
              WHERE LOWER(bubble_tag.value) = ANY($2::text[])
            ) THEN random()
          END,
          b.created_at DESC, b.id DESC
        LIMIT 10
      `, [userId, tags]),
    ]);
    return res.json({ ok: true, joined: joinedResult.rows, suggested: suggestedResult.rows });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.get('/api/bubbles/:bubbleId/mention-members', VerifToken, async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim().replace(/^@+/, '').toLowerCase() : '';
  const exact = req.query.exact === 'true';
  const sourcePostId = typeof req.query.source_post_id === 'string' ? req.query.source_post_id : '';
  if (!query || !/^[a-z0-9._-]{1,30}$/.test(query)) {
    return res.json({ ok: true, members: [] });
  }
  if (sourcePostId && !uuidPattern.test(sourcePostId)) return res.status(400).json({ ok: false, msg: 'Invalid source post.' });
  try {
    const userId = getUserId(req.user);
    let canViewSourcePost = false;
    if (exact && sourcePostId) {
      const sourcePost = await getVisiblePostForUser(sourcePostId, userId);
      canViewSourcePost = sourcePost?.bubble_id === req.params.bubbleId;
    }
    const { rows } = await pool.query(`
      SELECT member.id AS user_id, member.name, member.qiktag, member.avatar, member.intro
      FROM bubbles bubble
      JOIN (
        SELECT user_id FROM bubble_members WHERE bubble_id = $1
        UNION
        SELECT owner_id AS user_id FROM bubbles WHERE id = $1
      ) eligible ON true
      JOIN users member ON member.id = eligible.user_id AND member.acc_status = 'active'
      WHERE bubble.id = $1 AND bubble.expires_at > NOW()
        AND ((bubble.owner_id = $2 OR EXISTS (
          SELECT 1 FROM bubble_members viewer
          WHERE viewer.bubble_id = bubble.id AND viewer.user_id = $2
        )) OR $4::boolean)
        AND member.id <> $2
        AND ${exact ? 'LOWER(member.qiktag) = $3' : 'LEFT(LOWER(member.qiktag), CHAR_LENGTH($3)) = $3'}
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users blocked
          WHERE (blocked.user_id = $2 AND blocked.blocked_user_id = member.id)
             OR (blocked.user_id = member.id AND blocked.blocked_user_id = $2)
        )
      ORDER BY LOWER(member.qiktag), member.id
      LIMIT ${exact ? 1 : 8}
    `, [req.params.bubbleId, userId, query, canViewSourcePost]);
    return res.json({ ok: true, members: rows });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.post('/api/bubbles', VerifToken, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
  const tags = normalizeTags(req.body?.tags);
  const iconUrl = typeof req.body?.icon_url === 'string' ? req.body.icon_url : '';
  const coverUrl = typeof req.body?.cover_url === 'string' ? req.body.cover_url : null;
  const visibility = req.body?.visibility === 'private' ? 'private' : 'public';
  if (name.length < 2 || name.length > 60 || description.length > 1000 || tags.length > 8
    || (req.body?.tags !== undefined && !Array.isArray(req.body.tags))
    || (req.body?.icon_url !== undefined && typeof req.body.icon_url !== 'string')
    || (req.body?.cover_url !== undefined && req.body.cover_url !== null && typeof req.body.cover_url !== 'string')
    || (req.body?.visibility !== undefined && !['public', 'private'].includes(req.body.visibility))) {
    return res.status(400).json({ ok: false, msg: 'Bubble name must be 2-60 characters; description must be under 1000 characters.' });
  }
  const client = await pool.connect();
  try {
    const userId = getUserId(req.user);
    await client.query('BEGIN');
    await ensureArtworkOwnership([iconUrl, coverUrl], userId);
    const { rows } = await client.query(`
      INSERT INTO bubbles (owner_id, name, description, visibility, icon_url, cover_url, tags, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, NOW() + INTERVAL '30 days')
      RETURNING id
    `, [userId, name, description, visibility, iconUrl, coverUrl, JSON.stringify(tags)]);
    const bubbleId = rows[0].id;
    await client.query(
      "INSERT INTO bubble_members (bubble_id, user_id, role) VALUES ($1, $2, 'owner')",
      [bubbleId, userId],
    );
    await client.query('COMMIT');
    return res.status(201).json({ ok: true, bubble: await getBubble(bubbleId, userId) });
  } catch (error) {
    await client.query('ROLLBACK');
    return routeError(res, error, error.message?.includes('artwork') ? 400 : 500);
  } finally {
    client.release();
  }
});

router.patch('/api/bubbles/:bubbleId', VerifToken, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : null;
  const description = typeof req.body?.description === 'string' ? req.body.description.trim() : null;
  const tags = req.body?.tags === undefined ? undefined : normalizeTags(req.body.tags);
  const iconUrl = req.body?.icon_url;
  const coverUrl = req.body?.cover_url;
  const visibility = req.body?.visibility;
  const postPermission = req.body?.post_permission;
  if ((name !== null && (name.length < 2 || name.length > 60))
    || (description !== null && description.length > 1000)
    || (tags !== undefined && tags.length > 8)
    || (iconUrl !== undefined && typeof iconUrl !== 'string')
    || (coverUrl !== undefined && coverUrl !== null && typeof coverUrl !== 'string')
    || (visibility !== undefined && !['public', 'private'].includes(visibility))
    || (postPermission !== undefined && !['owner_only', 'admins', 'everyone'].includes(postPermission))) {
    return res.status(400).json({ ok: false, msg: 'Bubble details are invalid.' });
  }
  try {
    const userId = getUserId(req.user);
    if (!await isBubbleManager(req.params.bubbleId, userId, ['owner', 'admin'])) {
      return res.status(403).json({ ok: false, msg: 'Only bubble creators and admins can edit bubble details.' });
    }
    const { rows: currentRows } = await pool.query(
      'SELECT icon_url, cover_url FROM bubbles WHERE id = $1 AND expires_at > NOW()',
      [req.params.bubbleId],
    );
    if (!currentRows.length) return res.status(404).json({ ok: false, msg: 'Bubble not found.' });
    await ensureArtworkOwnership([
      iconUrl !== undefined && iconUrl !== currentRows[0].icon_url ? iconUrl : null,
      coverUrl !== undefined && coverUrl !== currentRows[0].cover_url ? coverUrl : null,
    ], userId);
    const fields = [];
    const values = [req.params.bubbleId];
    const addField = (field, value) => {
      values.push(value);
      fields.push(`${field} = $${values.length}`);
    };
    if (name !== null) addField('name', name);
    if (description !== null) addField('description', description);
    if (tags !== undefined) addField('tags', JSON.stringify(tags));
    if (iconUrl !== undefined) addField('icon_url', iconUrl);
    if (coverUrl !== undefined) addField('cover_url', coverUrl);
    if (visibility !== undefined) addField('visibility', visibility);
    if (postPermission !== undefined) addField('post_permission', postPermission);
    if (!fields.length) return res.status(400).json({ ok: false, msg: 'No bubble changes were provided.' });
    await pool.query(`UPDATE bubbles SET ${fields.join(', ')} WHERE id = $1`, values);
    return res.json({ ok: true, bubble: await getBubble(req.params.bubbleId, userId) });
  } catch (error) {
    return routeError(res, error, error.message?.includes('artwork') ? 400 : 500);
  }
});

router.delete('/api/bubbles/:bubbleId', VerifToken, verificationRateLimit, async (req, res) => {
  const { bubbleId } = req.params;
  if (!uuidPattern.test(bubbleId)) return res.status(400).json({ ok: false, msg: 'Invalid bubble.' });
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!password) return res.status(400).json({ ok: false, msg: 'Enter your account password to delete this bubble.' });

  const userId = getUserId(req.user);
  const client = await pool.connect();
  let mediaForCleanup = [];
  try {
    await client.query('BEGIN');
    const { rows: bubbleRows } = await client.query(`
      SELECT bubble.id, bubble.icon_url, bubble.cover_url, account.password_hash
      FROM bubbles bubble
      JOIN users account ON account.id = bubble.owner_id
      WHERE bubble.id = $1 AND bubble.owner_id = $2
      FOR UPDATE OF bubble, account
    `, [bubbleId, userId]);
    if (!bubbleRows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, msg: 'Bubble not found.' });
    }
    if (!(await bcrypt.compare(password, bubbleRows[0].password_hash))) {
      await client.query('ROLLBACK');
      return res.status(401).json({ ok: false, msg: 'The password is incorrect.' });
    }

    const { rows: postRows } = await client.query(
      'SELECT attachments FROM bubble_posts WHERE bubble_id = $1 FOR UPDATE',
      [bubbleId],
    );
    const { rows: replyRows } = await client.query(`
      SELECT reply.attachment
      FROM bubble_post_replies reply
      JOIN bubble_posts post ON post.id = reply.post_id
      WHERE post.bubble_id = $1 AND reply.attachment IS NOT NULL
      FOR UPDATE OF reply
    `, [bubbleId]);
    mediaForCleanup = [
      bubbleRows[0].icon_url,
      bubbleRows[0].cover_url,
      ...postRows.flatMap(({ attachments }) => Array.isArray(attachments) ? attachments : []),
      ...replyRows.map(({ attachment }) => attachment),
    ];

    const deleted = await client.query(
      'DELETE FROM bubbles WHERE id = $1 AND owner_id = $2 RETURNING id',
      [bubbleId, userId],
    );
    if (!deleted.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, msg: 'Bubble not found.' });
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    return routeError(res, error, 500);
  } finally {
    client.release();
  }

  let mediaCleanupFailures = 0;
  try {
    mediaCleanupFailures = await cleanupUnreferencedMedia(mediaForCleanup);
  } catch (error) {
    console.error('[bubble media cleanup error]', error?.message || error);
    mediaCleanupFailures = 1;
  }
  return res.json({ ok: true, media_cleanup_failures: mediaCleanupFailures });
});

router.get('/api/bubbles/:bubbleId', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const bubble = await getBubble(req.params.bubbleId, userId);
    if (!bubble) return res.status(404).json({ ok: false, msg: 'Bubble not found.' });
    const isManager = bubble.is_owner || ['admin', 'moderator'].includes(bubble.role || '');
    if (!isManager) return res.json({ ok: true, bubble });
    const { rows } = await pool.query(
      "SELECT COUNT(*)::int AS open_post_report_count FROM bubble_post_reports WHERE bubble_id = $1 AND status = 'open'",
      [req.params.bubbleId],
    );
    return res.json({
      ok: true,
      bubble: { ...bubble, open_post_report_count: Number(rows[0]?.open_post_report_count) || 0 },
    });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.get('/api/bubbles/:bubbleId/members', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    if (!await isBubbleManager(req.params.bubbleId, userId)) {
      return res.status(403).json({ ok: false, msg: 'Only bubble admins and moderators can manage members.' });
    }
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 40, 1), 100);
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
    if (cursor && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(cursor)) {
      return res.status(400).json({ ok: false, msg: 'Invalid bubble member cursor.' });
    }
    const cursorClause = cursor ? 'AND bm.user_id > $2::uuid' : '';
    const limitParameter = cursor ? '$3' : '$2';
    const queryValues = cursor ? [req.params.bubbleId, cursor, limit + 1] : [req.params.bubbleId, limit + 1];
    const [{ rows }, creatorResult] = await Promise.all([
      pool.query(`
      SELECT bm.user_id, bm.role, u.name, u.qiktag, u.avatar,
             sanction.action AS sanction_action, sanction.expires_at AS sanction_expires_at,
             (b.owner_id = bm.user_id) AS is_owner
      FROM bubble_members bm
      JOIN bubbles b ON b.id = bm.bubble_id
      JOIN users u ON u.id = bm.user_id
      LEFT JOIN bubble_user_sanctions sanction
        ON sanction.bubble_id = bm.bubble_id AND sanction.user_id = bm.user_id
        AND (sanction.action = 'banned' OR sanction.expires_at > NOW())
      WHERE bm.bubble_id = $1 ${cursorClause}
      ORDER BY bm.user_id
      LIMIT ${limitParameter}
      `, queryValues),
      cursor ? Promise.resolve({ rows: [] }) : pool.query(`
        SELECT bm.user_id, bm.role, u.name, u.qiktag, u.avatar,
               true AS is_owner
        FROM bubbles b
        JOIN bubble_members bm ON bm.bubble_id = b.id AND bm.user_id = b.owner_id
        JOIN users u ON u.id = bm.user_id
        WHERE b.id = $1
      `, [req.params.bubbleId]),
    ]);
    const hasMore = rows.length > limit;
    const members = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? String(members[members.length - 1].user_id) : null;
    return res.json({ ok: true, members, creator: creatorResult.rows[0] || null, nextCursor });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.get('/api/bubbles/:bubbleId/banned-members', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    if (!await isBubbleManager(req.params.bubbleId, userId)) {
      return res.status(403).json({ ok: false, msg: 'Only bubble admins and moderators can manage members.' });
    }
    const { rows } = await pool.query(`
      SELECT sanction.user_id, COALESCE(sanction.previous_role, 'member') AS role,
             user_account.name, user_account.qiktag, user_account.avatar,
             false AS is_owner, sanction.action AS sanction_action,
             sanction.expires_at AS sanction_expires_at,
             (sanction.previous_role IS NOT NULL) AS sanction_was_member,
             sanction.created_by AS sanction_created_by
      FROM bubble_user_sanctions sanction
      JOIN users user_account ON user_account.id = sanction.user_id
      WHERE sanction.bubble_id = $1 AND sanction.action = 'banned'
      ORDER BY sanction.created_at DESC, sanction.user_id
    `, [req.params.bubbleId]);
    return res.json({ ok: true, members: rows });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.patch('/api/bubbles/:bubbleId/members/:userId', VerifToken, async (req, res) => {
  const role = req.body?.role;
  if (!['admin', 'moderator', 'member'].includes(role)) {
    return res.status(400).json({ ok: false, msg: 'Choose a valid bubble role.' });
  }
  try {
    const userId = getUserId(req.user);
    const owner = await pool.query(
      'SELECT 1 FROM bubbles WHERE id = $1 AND owner_id = $2 AND expires_at > NOW()',
      [req.params.bubbleId, userId],
    );
    if (!owner.rowCount) return res.status(403).json({ ok: false, msg: 'Only the bubble creator can assign admin or moderator roles.' });
    const result = await pool.query(`
      UPDATE bubble_members bm SET role = $3
      FROM bubbles b
      WHERE bm.bubble_id = $1 AND bm.user_id = $2 AND b.id = bm.bubble_id
        AND b.owner_id <> bm.user_id
      RETURNING bm.user_id, bm.role
    `, [req.params.bubbleId, req.params.userId, role]);
    if (!result.rowCount) return res.status(404).json({ ok: false, msg: 'Bubble member not found.' });
    return res.json({ ok: true, member: result.rows[0] });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.delete('/api/bubbles/:bubbleId/members/:userId', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const result = await pool.query(`
      DELETE FROM bubble_members bm
      USING bubbles b
      WHERE bm.bubble_id = $1 AND bm.user_id = $2 AND b.id = bm.bubble_id
        AND b.expires_at > NOW() AND b.owner_id <> bm.user_id
        AND NOT EXISTS (
          SELECT 1 FROM bubble_user_sanctions sanction
          WHERE sanction.bubble_id = b.id AND sanction.user_id = $3
            AND (sanction.action = 'banned' OR sanction.expires_at > NOW())
        )
        AND (
          b.owner_id = $3
          OR EXISTS (
            SELECT 1 FROM bubble_members actor
            WHERE actor.bubble_id = b.id AND actor.user_id = $3
              AND actor.role IN ('admin', 'moderator') AND bm.role = 'member'
          )
        )
      RETURNING bm.user_id
    `, [req.params.bubbleId, req.params.userId, userId]);
    if (!result.rowCount) return res.status(403).json({ ok: false, msg: 'You cannot remove this bubble member.' });
    return res.json({ ok: true });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.put('/api/bubbles/:bubbleId/members/:userId/sanction', VerifToken, async (req, res) => {
  const action = req.body?.action;
  if (!['suspended', 'banned'].includes(action)) {
    return res.status(400).json({ ok: false, msg: 'Choose suspend or ban.' });
  }
  const requestedDurationHours = Number(req.body?.duration_hours ?? 168);
  const durationHours = [24, 168].includes(requestedDurationHours) ? requestedDurationHours : 168;
  const reportId = req.body?.report_id ? String(req.body.report_id) : '';
  const reviewNote = typeof req.body?.review_note === 'string' ? req.body.review_note.trim().slice(0, 1000) : '';
  if (action === 'suspended' && ![24, 168].includes(requestedDurationHours)) {
    return res.status(400).json({ ok: false, msg: 'Choose a 24-hour or 7-day activity restriction.' });
  }
  if (reportId && !uuidPattern.test(reportId)) {
    return res.status(400).json({ ok: false, msg: 'Invalid report.' });
  }
  const client = await pool.connect();
  try {
    const userId = getUserId(req.user);
    await client.query('BEGIN');
    const { rows } = await client.query(`
      SELECT b.owner_id, b.name AS bubble_name, actor.role AS actor_role, target_member.role AS target_role,
             (b.owner_id = target_user.id) AS target_is_owner,
             EXISTS (
               SELECT 1 FROM bubble_posts post
               WHERE post.bubble_id = b.id AND post.author_id = target_user.id
             ) AS has_post
      FROM bubbles b
      JOIN users target_user ON target_user.id = $3
      LEFT JOIN bubble_members actor ON actor.bubble_id = b.id AND actor.user_id = $2
      LEFT JOIN bubble_members target_member ON target_member.bubble_id = b.id AND target_member.user_id = $3
      WHERE b.id = $1 AND b.expires_at > NOW()
      FOR SHARE OF b
    `, [req.params.bubbleId, userId, req.params.userId]);
    const context = rows[0];
    if (!context) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, msg: 'Bubble member not found.' });
    }
    const isOwner = String(context.owner_id) === String(userId);
    const actorSanction = await getActiveBubbleSanction(req.params.bubbleId, userId, client);
    const isManager = !actorSanction && (isOwner || ['admin', 'moderator'].includes(context.actor_role));
    if (!isManager) {
      await client.query('ROLLBACK');
      return res.status(403).json({ ok: false, msg: 'Only bubble owners, admins, and moderators can manage sanctions.' });
    }
    if (context.target_is_owner) {
      await client.query('ROLLBACK');
      return res.status(403).json({ ok: false, msg: 'The bubble owner cannot be sanctioned.' });
    }
    if (context.target_role == null && !context.has_post) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, msg: 'Bubble member not found.' });
    }
    if (!isOwner && context.target_role !== 'member') {
      await client.query('ROLLBACK');
      return res.status(403).json({ ok: false, msg: 'Admins and moderators can only sanction regular members.' });
    }
    if (reportId) {
      const { rows: reportRows } = await client.query(`
        SELECT pr.id, pr.post_id
        FROM bubble_post_reports pr
        JOIN bubble_posts post ON post.id = pr.post_id
        WHERE pr.id = $1 AND pr.bubble_id = $2 AND pr.status = 'open' AND post.author_id = $3
        FOR UPDATE OF pr
      `, [reportId, req.params.bubbleId, req.params.userId]);
      if (!reportRows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, msg: 'Report not found for this author.' });
      }
    }
    const { rows: sanctionRows } = await client.query(`
      INSERT INTO bubble_user_sanctions (bubble_id, user_id, action, expires_at, previous_role, created_by)
      VALUES ($1, $2, $3,
              CASE WHEN $3 = 'suspended' THEN NOW() + ($6::int * INTERVAL '1 hour') ELSE NULL END,
              CASE WHEN $3 = 'banned' THEN $5 ELSE NULL END,
              $4)
      ON CONFLICT (bubble_id, user_id) DO UPDATE
      SET action = EXCLUDED.action, expires_at = EXCLUDED.expires_at,
          previous_role = EXCLUDED.previous_role,
          created_by = EXCLUDED.created_by, created_at = NOW(), updated_at = NOW()
      RETURNING action, expires_at, created_by
    `, [req.params.bubbleId, req.params.userId, action, userId, context.target_role, durationHours]);
    if (action === 'banned') {
      await client.query(
        'DELETE FROM bubble_members WHERE bubble_id = $1 AND user_id = $2',
        [req.params.bubbleId, req.params.userId],
      );
    }
    const restrictionDuration = action === 'suspended' ? `${durationHours === 24 ? '24 hours' : '7 days'}` : '';
    const moderationTitle = action === 'banned' ? 'Removed from a bubble' : 'Bubble activity restricted';
    const moderationBody = action === 'banned'
      ? `A moderator removed you from “${context.bubble_name}”. You cannot rejoin this bubble.`
      : `A moderator restricted your activity in “${context.bubble_name}” for ${restrictionDuration}. You cannot post or interact during the restriction.`;
    await client.query(`
      INSERT INTO user_notifications (recipient_id, type, actor_id, bubble_id, post_id, title, body)
      VALUES ($1, 'bubble_moderation', $2, $3, NULL, $4, $5)
    `, [req.params.userId, userId, req.params.bubbleId, moderationTitle, moderationBody]);
    if (reportId) {
      await client.query(`
        UPDATE bubble_post_reports
        SET status = 'resolved', review_outcome = $3, review_note = $4,
            reviewed_at = NOW(), reviewed_by = $5
        WHERE post_id = (
          SELECT post_id FROM bubble_post_reports WHERE id = $1 AND bubble_id = $2
        ) AND bubble_id = $2 AND status = 'open'
      `, [reportId, req.params.bubbleId, action === 'banned' ? 'member_banned' : 'activity_restricted', reviewNote, userId]);
    }
    await client.query('COMMIT');
    return res.json({ ok: true, sanction: sanctionRows[0], reportResolved: Boolean(reportId) });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    return routeError(res, error, 500);
  } finally {
    client.release();
  }
});

router.delete('/api/bubbles/:bubbleId/members/:userId/sanction', VerifToken, async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = getUserId(req.user);
    await client.query('BEGIN');
    const { rows } = await client.query(`
      SELECT b.owner_id, actor.role AS actor_role, target_member.role AS target_role,
             (b.owner_id = target_user.id) AS target_is_owner,
             sanction.action, sanction.previous_role, sanction.created_by
      FROM bubbles b
      JOIN bubble_user_sanctions sanction ON sanction.bubble_id = b.id AND sanction.user_id = $3
      JOIN users target_user ON target_user.id = $3
      LEFT JOIN bubble_members actor ON actor.bubble_id = b.id AND actor.user_id = $2
      LEFT JOIN bubble_members target_member ON target_member.bubble_id = b.id AND target_member.user_id = $3
      WHERE b.id = $1 AND b.expires_at > NOW()
      FOR UPDATE OF sanction
    `, [req.params.bubbleId, userId, req.params.userId]);
    const context = rows[0];
    if (!context) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, msg: 'Bubble sanction not found.' });
    }
    const isOwner = String(context.owner_id) === String(userId);
    const actorSanction = await getActiveBubbleSanction(req.params.bubbleId, userId, client);
    const isManager = !actorSanction && (isOwner || ['admin', 'moderator'].includes(context.actor_role));
    const targetRole = context.target_role || context.previous_role;
    const canManageTarget = isOwner || targetRole === 'member'
      || (context.action === 'banned' && String(context.created_by) === String(userId));
    if (!isManager || context.target_is_owner || !canManageTarget) {
      await client.query('ROLLBACK');
      return res.status(403).json({ ok: false, msg: 'You cannot restore access for this user.' });
    }
    await client.query(
      'DELETE FROM bubble_user_sanctions WHERE bubble_id = $1 AND user_id = $2',
      [req.params.bubbleId, req.params.userId],
    );
    if (context.action === 'banned' && context.previous_role) {
      await client.query(
        'INSERT INTO bubble_members (bubble_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [req.params.bubbleId, req.params.userId, context.previous_role || 'member'],
      );
    }
    await client.query('COMMIT');
    return res.json({ ok: true, membershipRestored: context.action === 'banned' && Boolean(context.previous_role) });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    return routeError(res, error, 500);
  } finally {
    client.release();
  }
});

router.get('/api/bubbles/:bubbleId/reports', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    if (!await isBubbleManager(req.params.bubbleId, userId)) {
      return res.status(403).json({ ok: false, msg: 'Only bubble admins and moderators can review reports.' });
    }
    const { rows } = await pool.query(`
      SELECT 'post' AS report_type, pr.id, pr.reason, pr.status, pr.created_at,
             pr.review_outcome,
             bp.id AS post_id, bp.bubble_id, bp.author_id AS post_author_id, b.name AS bubble_name,
             bp.caption AS post_caption, bp.post_type, bp.profile_access,
             bp.poll_data AS post_poll_data, bp.location AS post_location,
             bp.created_at AS post_created_at, bp.expires_at AS post_expires_at,
             bp.deleted_at AS post_deleted_at, bp.attachments AS post_attachments,
             (SELECT COUNT(*)::int FROM bubble_post_reactions reaction WHERE reaction.post_id = bp.id) AS post_likes_count,
             (SELECT COUNT(*)::int FROM bubble_post_replies reply
              WHERE reply.post_id = bp.id AND reply.deleted_at IS NULL) AS reply_count,
             (SELECT reaction FROM bubble_post_reactions mine
              WHERE mine.post_id = bp.id AND mine.user_id = $2) AS my_reaction,
             COALESCE((
               SELECT jsonb_agg(jsonb_build_object('reaction', grouped.reaction, 'count', grouped.count))
               FROM (
                 SELECT reaction, COUNT(*)::int AS count
                 FROM bubble_post_reactions
                 WHERE post_id = bp.id
                 GROUP BY reaction
                 ORDER BY count DESC
                 LIMIT 5
               ) grouped
             ), '[]'::jsonb) AS reactions,
             (SELECT COUNT(*)::int FROM bubble_post_reports duplicate_report WHERE duplicate_report.post_id = bp.id) AS post_report_count,
             author.name AS post_author,
             (author.id = b.owner_id) AS post_author_is_bubble_owner,
             author.qiktag AS post_author_qiktag, author.avatar AS post_author_avatar,
             sanction.action AS author_sanction_action,
             sanction.expires_at AS author_sanction_expires_at
      FROM bubble_post_reports pr
      JOIN bubble_posts bp ON bp.id = pr.post_id
      JOIN users author ON author.id = bp.author_id
      JOIN bubbles b ON b.id = pr.bubble_id AND b.expires_at > NOW()
      LEFT JOIN bubble_user_sanctions sanction
        ON sanction.bubble_id = pr.bubble_id AND sanction.user_id = author.id
        AND (sanction.action = 'banned' OR sanction.expires_at > NOW())
      WHERE pr.bubble_id = $1 AND pr.status = 'open'
      ORDER BY created_at DESC
    `, [req.params.bubbleId, userId]);
    const pollStates = await attachBubblePollStates(
      rows.map((report) => ({
        id: report.post_id,
        post_type: report.post_type,
        poll_data: report.post_poll_data,
      })),
      userId,
    );
    const pollStateByPostId = new Map(pollStates.map((post) => [String(post.id), post.poll_state || null]));
    const reports = rows.map((report) => ({
      ...report,
      post_preview: {
        id: report.post_id,
        bubble_id: report.bubble_id,
        author_id: report.post_author_id,
        author_name: report.post_author,
        author_qiktag: report.post_author_qiktag,
        author_avatar: report.post_author_avatar,
        caption: report.post_caption,
        post_type: report.post_type,
        poll_data: report.post_poll_data,
        poll_state: pollStateByPostId.get(String(report.post_id)) || null,
        profile_access: report.profile_access,
        visible_count: true,
        visible_counts: true,
        post_likes_count: Number(report.post_likes_count) || 0,
        reply_count: Number(report.reply_count) || 0,
        liked_by_me: Boolean(report.my_reaction),
        my_reaction: report.my_reaction,
        reactions: report.reactions || [],
        attachments: report.post_attachments || [],
        created_at: report.post_created_at,
        expires_at: report.post_expires_at,
        bubble_name: report.bubble_name,
      },
    }));
    return res.json({ ok: true, reports });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.patch('/api/bubbles/:bubbleId/reports/:reportId', VerifToken, async (req, res) => {
  const table = req.body?.report_type === 'post' ? 'bubble_post_reports' : null;
  const status = req.body?.status;
  const reviewOutcome = req.body?.review_outcome;
  const reviewNote = typeof req.body?.review_note === 'string' ? req.body.review_note.trim().slice(0, 1000) : '';
  const validOutcomes = ['author_warned', 'post_removed', 'activity_restricted', 'member_banned', 'no_violation', 'duplicate'];
  if (!table || !['open', 'resolved'].includes(status)
    || (status === 'resolved' && !validOutcomes.includes(reviewOutcome))) {
    return res.status(400).json({ ok: false, msg: 'Choose a valid report status.' });
  }
  try {
    const userId = getUserId(req.user);
    if (!await isBubbleManager(req.params.bubbleId, userId)) {
      return res.status(403).json({ ok: false, msg: 'Only bubble admins and moderators can review reports.' });
    }
    const result = await pool.query(
      `UPDATE ${table}
       SET status = $3,
           review_outcome = CASE WHEN $3 = 'resolved' THEN $4 ELSE '' END,
           review_note = CASE WHEN $3 = 'resolved' THEN $5 ELSE '' END,
           reviewed_at = CASE WHEN $3 = 'resolved' THEN NOW() ELSE NULL END,
           reviewed_by = CASE WHEN $3 = 'resolved' THEN $6 ELSE NULL END
       WHERE id = $1 AND bubble_id = $2
       RETURNING id, status, review_outcome, review_note, reviewed_at`,
      [req.params.reportId, req.params.bubbleId, status, reviewOutcome || '', reviewNote, userId],
    );
    if (!result.rowCount) return res.status(404).json({ ok: false, msg: 'Report not found.' });
    return res.json({ ok: true, report: result.rows[0] });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.post('/api/bubbles/:bubbleId/reports/:reportId/warn', VerifToken, async (req, res) => {
  const reviewNote = typeof req.body?.review_note === 'string' ? req.body.review_note.trim().slice(0, 1000) : '';
  const client = await pool.connect();
  try {
    const userId = getUserId(req.user);
    if (!await isBubbleManager(req.params.bubbleId, userId)) {
      return res.status(403).json({ ok: false, msg: 'Only bubble admins and moderators can review reports.' });
    }
    await client.query('BEGIN');
    const { rows } = await client.query(`
      SELECT pr.id, pr.status, pr.reason, bp.id AS post_id, bp.author_id,
             b.name AS bubble_name, author.name AS author_name
      FROM bubble_post_reports pr
      JOIN bubble_posts bp ON bp.id = pr.post_id
      JOIN bubbles b ON b.id = pr.bubble_id
      JOIN users author ON author.id = bp.author_id
      WHERE pr.id = $1 AND pr.bubble_id = $2
      FOR UPDATE OF pr
    `, [req.params.reportId, req.params.bubbleId]);
    const report = rows[0];
    if (!report) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, msg: 'Report not found.' });
    }
    if (report.status !== 'open') {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, msg: 'Reopen this report before warning the author.' });
    }
    await client.query(`
      INSERT INTO user_notifications (recipient_id, type, actor_id, bubble_id, post_id, title, body)
      VALUES ($1, 'bubble_warning', $2, $3, $4, 'Bubble moderation warning', $5)
      ON CONFLICT DO UPDATE
      SET actor_id = EXCLUDED.actor_id, bubble_id = EXCLUDED.bubble_id,
          title = EXCLUDED.title, body = EXCLUDED.body, created_at = NOW(), read_at = NULL
    `, [
      report.author_id,
      userId,
      req.params.bubbleId,
      report.post_id,
      `A moderator warned you about a post in “${report.bubble_name}”. Report reason: ${report.reason}`,
    ]);
    const { rows: updated } = await client.query(`
      UPDATE bubble_post_reports
      SET status = 'resolved', review_outcome = 'author_warned', review_note = $3,
          reviewed_at = NOW(), reviewed_by = $4
      WHERE post_id = $5 AND bubble_id = $2 AND status = 'open'
      RETURNING id, status, review_outcome, review_note, reviewed_at
    `, [req.params.reportId, req.params.bubbleId, reviewNote, userId, report.post_id]);
    await client.query('COMMIT');
    return res.json({ ok: true, report: updated[0], author_name: report.author_name });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    return routeError(res, error, 500);
  } finally {
    client.release();
  }
});

router.post('/api/bubbles/:bubbleId/reports/:reportId/remove-post', VerifToken, async (req, res) => {
  const reviewNote = typeof req.body?.review_note === 'string' ? req.body.review_note.trim().slice(0, 1000) : '';
  const client = await pool.connect();
  try {
    const userId = getUserId(req.user);
    if (!await isBubbleManager(req.params.bubbleId, userId)) {
      return res.status(403).json({ ok: false, msg: 'Only bubble admins and moderators can review reports.' });
    }
    await client.query('BEGIN');
    const { rows } = await client.query(`
      SELECT pr.id, bp.id AS post_id, bp.author_id, bp.deleted_at,
             pr.reason, b.name AS bubble_name
      FROM bubble_post_reports pr
      JOIN bubble_posts bp ON bp.id = pr.post_id
      JOIN bubbles b ON b.id = pr.bubble_id
      WHERE pr.id = $1 AND pr.bubble_id = $2 AND pr.status = 'open'
      FOR UPDATE OF pr, bp
    `, [req.params.reportId, req.params.bubbleId]);
    if (!rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, msg: 'Report or post not found.' });
    }
    const { rows: postRows } = await client.query(`
      UPDATE bubble_posts SET deleted_at = COALESCE(deleted_at, NOW())
      WHERE id = $1
      RETURNING deleted_at
    `, [rows[0].post_id]);
    await client.query(`
      INSERT INTO user_notifications (recipient_id, type, actor_id, bubble_id, post_id, title, body)
      VALUES ($1, 'bubble_moderation', $2, $3, NULL, 'Post removed from a bubble', $4)
    `, [
      rows[0].author_id,
      userId,
      req.params.bubbleId,
      `A moderator removed your post from “${rows[0].bubble_name}” after a report. Report reason: ${rows[0].reason}`,
    ]);
    const { rows: updated } = await client.query(`
      UPDATE bubble_post_reports
      SET status = 'resolved', review_outcome = 'post_removed', review_note = $3,
          reviewed_at = NOW(), reviewed_by = $4
      WHERE post_id = $1 AND bubble_id = $2 AND status = 'open'
      RETURNING id, status, review_outcome, review_note, reviewed_at
    `, [rows[0].post_id, req.params.bubbleId, reviewNote, userId]);
    await client.query('COMMIT');
    return res.json({ ok: true, post_deleted_at: postRows[0].deleted_at, resolved_report_ids: updated.map(report => report.id) });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    return routeError(res, error, 500);
  } finally {
    client.release();
  }
});

router.patch('/api/bubbles/:bubbleId/posts/:postId/moderation', VerifToken, async (req, res) => {
  if (req.body?.action !== 'restore') {
    return res.status(400).json({ ok: false, msg: 'Choose a valid post moderation action.' });
  }
  try {
    const userId = getUserId(req.user);
    if (!await isBubbleManager(req.params.bubbleId, userId)) {
      return res.status(403).json({ ok: false, msg: 'Only bubble admins and moderators can restore posts.' });
    }
    const result = await pool.query(`
      UPDATE bubble_posts
      SET deleted_at = NULL
      WHERE id = $1 AND bubble_id = $2 AND deleted_at IS NOT NULL AND expires_at > NOW()
      RETURNING id
    `, [req.params.postId, req.params.bubbleId]);
    if (!result.rowCount) return res.status(404).json({ ok: false, msg: 'Removed post is no longer available to restore.' });
    return res.json({ ok: true });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.post('/api/bubbles/:bubbleId/join', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const sanction = await getActiveBubbleSanction(req.params.bubbleId, userId);
    if (sanction) {
      return res.status(403).json({
        ok: false,
        msg: sanction.action === 'banned'
          ? 'You are banned from this bubble.'
          : 'You are suspended from this bubble until your suspension ends.',
      });
    }
    const bubble = await getBubble(req.params.bubbleId, userId);
    if (!bubble) return res.status(404).json({ ok: false, msg: 'Bubble not found.' });
    await pool.query('INSERT INTO bubble_members (bubble_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.params.bubbleId, userId]);
    return res.json({ ok: true, bubble: await getBubble(req.params.bubbleId, userId) });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.delete('/api/bubbles/:bubbleId/membership', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const bubble = await pool.query('SELECT owner_id FROM bubbles WHERE id = $1 AND expires_at > NOW()', [req.params.bubbleId]);
    if (!bubble.rowCount) return res.status(404).json({ ok: false, msg: 'Bubble not found.' });
    if (bubble.rows[0].owner_id === userId) {
      return res.status(403).json({ ok: false, msg: 'The bubble owner cannot leave the bubble.' });
    }
    const result = await pool.query(
      'DELETE FROM bubble_members WHERE bubble_id = $1 AND user_id = $2 RETURNING bubble_id',
      [req.params.bubbleId, userId],
    );
    if (!result.rowCount) return res.status(404).json({ ok: false, msg: 'Bubble membership not found.' });
    return res.json({ ok: true });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.get('/api/bubbles/:bubbleId/invite-contacts', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const access = await pool.query(`
      SELECT 1 FROM bubble_members bm
      JOIN bubbles b ON b.id = bm.bubble_id AND b.expires_at > NOW()
      WHERE bm.bubble_id = $1 AND bm.user_id = $2
    `, [req.params.bubbleId, userId]);
    if (!access.rowCount) return res.status(403).json({ ok: false, msg: 'Join this bubble before inviting people.' });

    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 40, 1), 80);
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
    if (cursor && !uuidPattern.test(cursor)) return res.status(400).json({ ok: false, msg: 'Invalid contact cursor.' });
    const { rows } = await pool.query(`
      SELECT DISTINCT u.id AS user_id, u.name, u.qiktag, u.avatar
      FROM chats c
      JOIN chat_members current_member ON current_member.chat_id = c.id AND current_member.user_id = $1
      JOIN chat_members contact_member ON contact_member.chat_id = c.id AND contact_member.user_id <> $1
      JOIN users u ON u.id = contact_member.user_id AND u.acc_status = 'active'
      WHERE ($2::uuid IS NULL OR u.id > $2::uuid)
        AND NOT EXISTS (
          SELECT 1 FROM bubble_members existing
          WHERE existing.bubble_id = $3 AND existing.user_id = u.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM bubble_invitations pending
          WHERE pending.bubble_id = $3 AND pending.invitee_id = u.id AND pending.status = 'pending'
        )
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users bu
          WHERE (bu.user_id = $1 AND bu.blocked_user_id = u.id)
             OR (bu.user_id = u.id AND bu.blocked_user_id = $1)
        )
      ORDER BY u.id
      LIMIT $4
    `, [userId, cursor, req.params.bubbleId, limit + 1]);
    const hasMore = rows.length > limit;
    const contacts = hasMore ? rows.slice(0, limit) : rows;
    return res.json({
      ok: true,
      contacts,
      nextCursor: hasMore ? String(contacts[contacts.length - 1].user_id) : null,
    });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.post('/api/bubbles/:bubbleId/invitations', VerifToken, async (req, res) => {
  const inviteeIds = Array.isArray(req.body?.inviteeIds)
    ? [...new Set(req.body.inviteeIds.filter((id) => typeof id === 'string'))]
    : [];
  if (!inviteeIds.length || inviteeIds.length > 50 || inviteeIds.some((id) => !uuidPattern.test(id))) {
    return res.status(400).json({ ok: false, msg: 'Choose up to 50 valid people to invite.' });
  }

  const client = await pool.connect();
  try {
    const userId = getUserId(req.user);
    await client.query('BEGIN');
    const { rows: bubbleRows } = await client.query(`
      SELECT b.name
      FROM bubbles b
      JOIN bubble_members bm ON bm.bubble_id = b.id AND bm.user_id = $2
      WHERE b.id = $1 AND b.expires_at > NOW()
      FOR SHARE OF b
    `, [req.params.bubbleId, userId]);
    if (!bubbleRows.length) {
      await client.query('ROLLBACK');
      return res.status(403).json({ ok: false, msg: 'Join this bubble before inviting people.' });
    }
    const inviterSanction = await getActiveBubbleSanction(req.params.bubbleId, userId, client);
    if (inviterSanction) {
      await client.query('ROLLBACK');
      return res.status(403).json({ ok: false, msg: 'You cannot invite people while suspended or banned from this bubble.' });
    }

    const { rows: inviterRows } = await client.query('SELECT name FROM users WHERE id = $1', [userId]);
    const { rows: invitations } = await client.query(`
      WITH chat_contacts AS (
        SELECT DISTINCT contact_member.user_id AS invitee_id
        FROM chats c
        JOIN chat_members current_member ON current_member.chat_id = c.id AND current_member.user_id = $2
        JOIN chat_members contact_member ON contact_member.chat_id = c.id
        WHERE contact_member.user_id = ANY($3::uuid[])
          AND contact_member.user_id <> $2
      ),
      eligible AS (
        SELECT cc.invitee_id
        FROM chat_contacts cc
        JOIN users invitee ON invitee.id = cc.invitee_id AND invitee.acc_status = 'active'
        WHERE NOT EXISTS (
          SELECT 1 FROM bubble_members existing
          WHERE existing.bubble_id = $1 AND existing.user_id = cc.invitee_id
        )
          AND NOT EXISTS (
            SELECT 1 FROM blocked_users bu
            WHERE (bu.user_id = $2 AND bu.blocked_user_id = cc.invitee_id)
               OR (bu.user_id = cc.invitee_id AND bu.blocked_user_id = $2)
          )
      ),
      created AS (
        INSERT INTO bubble_invitations (bubble_id, inviter_id, invitee_id)
        SELECT $1, $2, eligible.invitee_id FROM eligible
        ON CONFLICT (bubble_id, invitee_id) WHERE status = 'pending' DO NOTHING
        RETURNING id, invitee_id
      )
      SELECT id, invitee_id FROM created
    `, [req.params.bubbleId, userId, inviteeIds]);

    if (invitations.length) {
      await client.query(`
        INSERT INTO user_notifications
          (recipient_id, type, actor_id, bubble_id, invitation_id, title, body)
        SELECT created.invitee_id, 'bubble_invite', $1, $2, created.id, $3,
               $4 || ' invited you to join this bubble.'
        FROM unnest($5::uuid[], $6::uuid[]) AS created(id, invitee_id)
        ON CONFLICT (invitation_id) WHERE invitation_id IS NOT NULL DO NOTHING
      `, [
        userId,
        req.params.bubbleId,
        bubbleRows[0].name,
        inviterRows[0]?.name || 'Someone',
        invitations.map(({ id }) => id),
        invitations.map(({ invitee_id }) => invitee_id),
      ]);
    }
    await client.query('COMMIT');
    return res.json({ ok: true, invitedCount: invitations.length });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => undefined);
    return routeError(res, error, 500);
  } finally {
    client.release();
  }
});

router.post('/api/bubbles/invitations/:invitationId/respond', VerifToken, async (req, res) => {
  const action = req.body?.action;
  if (!['accept', 'decline'].includes(action)) return res.status(400).json({ ok: false, msg: 'Choose accept or decline.' });
  const client = await pool.connect();
  try {
    const userId = getUserId(req.user);
    await client.query('BEGIN');
    const { rows } = await client.query(`
      SELECT i.id, i.bubble_id, i.inviter_id, i.status, b.name, b.owner_id
      FROM bubble_invitations i
      JOIN bubbles b ON b.id = i.bubble_id
      WHERE i.id = $1 AND i.invitee_id = $2
      FOR UPDATE OF i
    `, [req.params.invitationId, userId]);
    const invitation = rows[0];
    if (!invitation || invitation.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, msg: 'This invitation is no longer available.' });
    }
    if (action === 'accept') {
      const activeBubble = await client.query(
        'SELECT 1 FROM bubbles WHERE id = $1 AND expires_at > NOW()',
        [invitation.bubble_id],
      );
      if (!activeBubble.rowCount) {
        await client.query('ROLLBACK');
        return res.status(410).json({ ok: false, msg: 'This bubble has expired.' });
      }
      const sanction = await getActiveBubbleSanction(invitation.bubble_id, userId, client);
      if (sanction) {
        await client.query('ROLLBACK');
        return res.status(403).json({
          ok: false,
          msg: sanction.action === 'banned'
            ? 'You are banned from this bubble.'
            : 'You are suspended from this bubble until your suspension ends.',
        });
      }
      const { rowCount: blocked } = await client.query(`
        SELECT 1 FROM blocked_users
        WHERE (user_id = $1 AND blocked_user_id = $2)
           OR (user_id = $2 AND blocked_user_id = $1)
      `, [userId, invitation.inviter_id]);
      if (blocked) {
        await client.query('ROLLBACK');
        return res.status(403).json({ ok: false, msg: 'You cannot accept this invitation.' });
      }
      await client.query(
        'INSERT INTO bubble_members (bubble_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [invitation.bubble_id, userId],
      );
    }
    await client.query(
      'UPDATE bubble_invitations SET status = $2, responded_at = NOW() WHERE id = $1',
      [invitation.id, action === 'accept' ? 'accepted' : 'declined'],
    );
    await client.query(
      'UPDATE user_notifications SET read_at = COALESCE(read_at, NOW()) WHERE invitation_id = $1 AND recipient_id = $2',
      [invitation.id, userId],
    );
    await client.query('COMMIT');
    return res.json({ ok: true, status: action === 'accept' ? 'accepted' : 'declined', bubbleId: invitation.bubble_id });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => undefined);
    return routeError(res, error, 500);
  } finally {
    client.release();
  }
});

router.get('/api/bubbles/:bubbleId/posts', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const access = await pool.query(
      `SELECT b.visibility,
              EXISTS(SELECT 1 FROM bubble_members bm WHERE bm.bubble_id = b.id AND bm.user_id = $2) AS is_member,
              EXISTS(
                SELECT 1 FROM bubble_user_sanctions sanction
                WHERE sanction.bubble_id = b.id AND sanction.user_id = $2
                  AND sanction.action = 'banned'
              ) AS is_banned
       FROM bubbles b
       WHERE b.id = $1 AND b.expires_at > NOW()`,
      [req.params.bubbleId, userId],
    );
    const bubbleAccess = access.rows[0];
    if (bubbleAccess?.is_banned) return res.status(403).json({ ok: false, msg: 'You are banned from this bubble.' });
    if (!bubbleAccess || (!bubbleAccess.is_member && bubbleAccess.visibility !== 'public')) {
      return res.status(403).json({ ok: false, msg: 'Join this bubble to view its posts.' });
    }
    const isMember = Boolean(bubbleAccess.is_member);
    const rawLimit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), MAX_PAGE_SIZE);
    const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
    const cursorParts = rawCursor?.split('|') || [];
    if (rawCursor && (cursorParts.length !== 2 || !cursorParts[0] || !cursorParts[1])) {
      return res.status(400).json({ ok: false, msg: 'Invalid feed cursor.' });
    }
    if (!isMember && rawCursor) return res.status(403).json({ ok: false, msg: 'Join this bubble to load more posts.' });
    const limit = isMember ? rawLimit : 5;
    const { rows } = await pool.query(`
      SELECT bp.id, bp.bubble_id, bp.author_id, bp.caption, bp.post_type, bp.poll_data, bp.poll_ended_reason, bp.notifications_on,
             bp.profile_access, bp.allow_save, bp.attachments, bp.created_at, bp.expires_at,
             u.name AS author_name, u.qiktag AS author_qiktag, u.avatar AS author_avatar,
             COUNT(DISTINCT r.user_id)::int AS post_likes_count,
             (SELECT COUNT(*)::int FROM bubble_post_replies reply
              WHERE reply.post_id = bp.id AND reply.deleted_at IS NULL) AS reply_count,
             COALESCE(BOOL_OR(r.user_id = $2::uuid), false) AS liked_by_me,
             (SELECT reaction FROM bubble_post_reactions mine WHERE mine.post_id = bp.id AND mine.user_id = $2) AS my_reaction,
             COALESCE((
               SELECT jsonb_agg(jsonb_build_object('reaction', grouped.reaction, 'count', grouped.count))
               FROM (
                 SELECT reaction, COUNT(*)::int AS count
                 FROM bubble_post_reactions
                 WHERE post_id = bp.id
                 GROUP BY reaction
                 ORDER BY count DESC
                 LIMIT 5
               ) grouped
             ), '[]'::jsonb) AS reactions
      FROM bubble_posts bp
      JOIN users u ON u.id = bp.author_id
      LEFT JOIN bubble_post_reactions r ON r.post_id = bp.id
      WHERE bp.bubble_id = $1 AND bp.deleted_at IS NULL AND bp.expires_at > NOW()
        AND NOT EXISTS (
          SELECT 1 FROM bubble_post_hides hidden
          WHERE hidden.user_id = $2::uuid AND hidden.post_id = bp.id
        )
        AND ($3::timestamptz IS NULL OR (bp.created_at, bp.id) < ($3::timestamptz, $4::uuid))
        AND EXISTS (SELECT 1 FROM bubbles b WHERE b.id = bp.bubble_id AND b.expires_at > NOW())
        AND ($6::boolean = true OR EXISTS (
          SELECT 1 FROM bubble_members bm WHERE bm.bubble_id = bp.bubble_id AND bm.user_id = $2
        ))
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users bu
          WHERE (bu.user_id = $2 AND bu.blocked_user_id = bp.author_id)
             OR (bu.user_id = bp.author_id AND bu.blocked_user_id = $2)
        )
        AND NOT EXISTS (
          SELECT 1 FROM bubble_user_sanctions sanction
          WHERE sanction.bubble_id = bp.bubble_id AND sanction.user_id = $2
            AND sanction.action = 'banned'
        )
        AND ($7::boolean = false OR bp.author_id = $2::uuid)
      GROUP BY bp.id, u.id
      ORDER BY bp.created_at DESC, bp.id DESC
      LIMIT $5
    `, [req.params.bubbleId, userId, cursorParts[0] || null, cursorParts[1] || null, limit + 1, !isMember, req.query.mine === 'true']);
    const hasMore = rows.length > limit;
    const posts = await attachBubblePollStates(hasMore ? rows.slice(0, limit) : rows, userId);
    return res.json({
      ok: true,
      posts,
      nextCursor: isMember && hasMore ? `${posts[posts.length - 1].created_at}|${posts[posts.length - 1].id}` : null,
    });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.post('/api/posts', VerifToken, async (req, res) => {
  const caption = typeof req.body?.caption === 'string' ? req.body.caption.trim() : '';
  const bubbleId = req.body?.bubble_id;
  const postType = req.body?.post_type ?? 'standard';
  if (!bubbleId || caption.length > 5000 || !['standard', 'poll'].includes(postType)) {
    return res.status(400).json({ ok: false, msg: 'Choose a bubble, a valid post type, and keep the caption under 5000 characters.' });
  }
  let pollData = null;
  if (postType === 'poll') {
    try {
      pollData = parsePollData(req.body?.poll_data);
    } catch (error) {
      return res.status(400).json({ ok: false, msg: error.message });
    }
  } else if (req.body?.poll_data != null) {
    return res.status(400).json({ ok: false, msg: 'Poll details require a poll post type.' });
  }
  let attachments;
  try {
    attachments = parseAttachments(req.body?.attachments ?? []);
  } catch (error) {
    return res.status(400).json({ ok: false, msg: error.message });
  }
  if (!caption && attachments.length === 0 && !pollData) return res.status(400).json({ ok: false, msg: 'Write something or add media before sharing.' });
  try {
    const userId = getUserId(req.user);
    const sanction = await getActiveBubbleSanction(bubbleId, userId);
    if (sanction) {
      return res.status(403).json({
        ok: false,
        msg: sanction.action === 'banned'
          ? 'You are banned from this bubble.'
          : 'You are suspended from this bubble until your suspension ends.',
      });
    }
    await ensureMediaOwnership(attachments, userId);
    const { rows: memberRows } = await pool.query(
      `SELECT b.owner_id, b.post_permission, bm.role
       FROM bubble_members bm
       JOIN bubbles b ON b.id = bm.bubble_id AND b.expires_at > NOW()
       WHERE bm.bubble_id = $1 AND bm.user_id = $2`,
      [bubbleId, userId],
    );
    if (!memberRows.length) return res.status(403).json({ ok: false, msg: 'Join this bubble before posting.' });
    const membership = memberRows[0];
    const isOwner = String(membership.owner_id) === String(userId) || membership.role === 'owner';
    const canPost = membership.post_permission === 'everyone'
      || isOwner
      || (membership.post_permission === 'admins' && membership.role === 'admin');
    if (!canPost) {
      const message = membership.post_permission === 'owner_only'
        ? 'Only the bubble creator can post here.'
        : 'Only bubble admins can post here.';
      return res.status(403).json({ ok: false, msg: message });
    }
    const { rows: privacyRows } = await pool.query(
      'SELECT block_unknown_profile_visits_from_posts FROM users WHERE id = $1',
      [userId],
    );
    const profileAccess = privacyRows[0]?.block_unknown_profile_visits_from_posts
      ? true
      : req.body?.profile_access !== false;
    const pollExpiresAt = pollData?.settings.expiresAt ?? null;
    const pollPostExpiresAt = pollData
      ? new Date(pollExpiresAt === null
        ? Date.now() + POLL_INACTIVITY_DAYS * 24 * 60 * 60 * 1000 + POLL_END_DISPLAY_HOURS * 60 * 60 * 1000
        : pollExpiresAt + POLL_END_DISPLAY_HOURS * 60 * 60 * 1000)
      : null;
    const client = await pool.connect();
    let createdPost;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(`
        INSERT INTO bubble_posts (bubble_id, author_id, caption, post_type, poll_data, notifications_on, profile_access, allow_save, attachments, expires_at)
        VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::jsonb, COALESCE($10::timestamptz, NOW() + INTERVAL '7 days'))
        RETURNING id, bubble_id, author_id, caption, post_type, poll_data, poll_ended_reason, notifications_on, profile_access, allow_save, attachments, created_at, expires_at
      `, [
        bubbleId,
        userId,
        caption,
        postType,
        pollData ? JSON.stringify(pollData) : null,
        req.body?.notifications_on !== false,
        profileAccess,
        req.body?.allow_save === true,
        JSON.stringify(attachments),
        pollPostExpiresAt,
      ]);
      createdPost = rows[0];

      if (pollData) {
        await client.query(`
          INSERT INTO bubble_post_polls (post_id, option_count, allow_multiple_options, anonymous_voting, expires_at)
          VALUES ($1, $2, $3, $4, $5)
        `, [createdPost.id, pollData.options.length, pollData.settings.allowMultipleOptions, pollData.settings.anonymousVoting, pollExpiresAt === null ? null : new Date(pollExpiresAt)]);
      }

      if (req.body?.notifications_on !== false) {
        const [{ rows: recipientRows }, { rows: activityRows }] = await Promise.all([
          client.query(`
            SELECT DISTINCT bm.user_id AS recipient_id
            FROM bubble_members bm
            JOIN users recipient ON recipient.id = bm.user_id AND recipient.acc_status = 'active'
            WHERE bm.bubble_id = $1 AND bm.user_id <> $2
              AND bm.notifications_muted = false AND bm.bubble_muted = false
              AND NOT EXISTS (
                SELECT 1 FROM blocked_users bu
                WHERE (bu.user_id = bm.user_id AND bu.blocked_user_id = $2)
                   OR (bu.user_id = $2 AND bu.blocked_user_id = bm.user_id)
              )
          `, [bubbleId, userId]),
          client.query(`
            SELECT b.name AS bubble_name, u.name AS author_name
            FROM bubbles b JOIN users u ON u.id = $2
            WHERE b.id = $1
          `, [bubbleId, userId]),
        ]);
        if (recipientRows.length && activityRows[0]) {
          const recipients = [...new Set(recipientRows.map(({ recipient_id }) => String(recipient_id)))];
          const bubbleName = activityRows[0].bubble_name;
          const authorName = activityRows[0].author_name;
          await client.query(`
            WITH notification_rows AS (
              INSERT INTO user_notifications
              (recipient_id, type, actor_id, bubble_id, post_id, title, body)
              SELECT recipient_id, 'bubble_activity', $2, $3, $4, $5, $6
              FROM unnest($1::uuid[]) AS recipient_id
              ON CONFLICT DO UPDATE
              SET actor_id = EXCLUDED.actor_id,
                  bubble_id = EXCLUDED.bubble_id,
                  title = EXCLUDED.title,
                  body = EXCLUDED.body,
                  created_at = NOW(),
                  read_at = NULL
              RETURNING id, recipient_id
            )
            INSERT INTO bubble_push_jobs
              (notification_id, recipient_id, bubble_id, post_id, bubble_name, author_name)
            SELECT id, recipient_id, $3, $4, $7, $8
            FROM notification_rows
            ON CONFLICT (recipient_id, post_id) DO UPDATE
            SET notification_id = EXCLUDED.notification_id
          `, [
            recipients,
            userId,
            bubbleId,
            createdPost.id,
            bubbleName,
            `${authorName} shared a new activity.`,
            bubbleName,
            authorName,
          ]);
        }
      }
      const mentionText = [caption, pollData?.question].filter(Boolean).join('\n');
      if (extractMentionHandles(mentionText).length) {
        const { rows: bubbleNameRows } = await client.query('SELECT name FROM bubbles WHERE id = $1', [bubbleId]);
        await notifyMentionedBubbleMembers(client, {
          text: mentionText,
          authorId: userId,
          bubbleId,
          postId: createdPost.id,
          bubbleName: bubbleNameRows[0]?.name,
          context: 'post',
        });
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    return res.status(201).json({ ok: true, post: createdPost });
  } catch (error) {
    return routeError(res, error, error.message?.includes('owned by') || error.message?.includes('Uploaded media') ? 400 : 500);
  }
});

router.post('/api/posts/:postId/poll-votes', VerifToken, async (req, res) => {
  const rawOptionIndices = req.body?.option_indices;
  if (!Array.isArray(rawOptionIndices) || rawOptionIndices.length > 8
    || rawOptionIndices.some((index) => !Number.isInteger(index) || index < 0 || index > 7)) {
    return res.status(400).json({ ok: false, msg: 'Choose valid poll options.' });
  }
  const optionIndices = [...new Set(rawOptionIndices)];
  let client;
  try {
    const userId = getUserId(req.user);
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows } = await client.query(`
      SELECT poll.post_id, bp.bubble_id, poll.option_count, poll.allow_multiple_options, poll.anonymous_voting,
             poll.expires_at,
             (poll.expires_at IS NOT NULL AND poll.expires_at <= NOW()) AS expired,
             (poll.updated_at <= NOW() - INTERVAL '14 days') AS inactive
      FROM bubble_post_polls poll
      JOIN bubble_posts bp ON bp.id = poll.post_id
      JOIN bubbles b ON b.id = bp.bubble_id AND b.expires_at > NOW()
      JOIN bubble_members member ON member.bubble_id = b.id AND member.user_id = $2
      WHERE poll.post_id = $1 AND bp.deleted_at IS NULL
      FOR UPDATE OF poll
    `, [req.params.postId, userId]);
    const poll = rows[0];
    if (poll) {
      const sanction = await getActiveBubbleSanction(poll.bubble_id, userId, client);
      if (sanction) {
        await client.query('ROLLBACK');
        return res.status(403).json({ ok: false, msg: 'You are suspended from this bubble until your suspension ends.' });
      }
    }
    if (!poll) {
      const { rows: endedRows } = await client.query(`
        SELECT bp.poll_ended_reason, bp.poll_data->'settings'->>'expiresAt' AS poll_expires_at
        FROM bubble_posts bp
        JOIN bubble_members member ON member.bubble_id = bp.bubble_id AND member.user_id = $2
        WHERE bp.id = $1 AND bp.post_type = 'poll' AND bp.deleted_at IS NULL
      `, [req.params.postId, userId]);
      if (endedRows.length) {
        const pollExpiry = Number(endedRows[0].poll_expires_at || 0);
        const endedReason = endedRows[0].poll_ended_reason
          || (pollExpiry > 0 && pollExpiry <= Date.now() ? 'expiry' : 'inactivity');
        await client.query(`
          UPDATE bubble_posts
          SET poll_ended_reason = COALESCE(poll_ended_reason, $2),
              expires_at = CASE WHEN poll_ended_reason IS NULL
                THEN NOW() + ($3::int * INTERVAL '1 hour')
                ELSE expires_at END
          WHERE id = $1
        `, [req.params.postId, endedReason, POLL_END_DISPLAY_HOURS]);
        await client.query('COMMIT');
        return res.json({ ok: true, poll_state: null, ended_reason: endedReason });
      }
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, msg: 'Poll not found or unavailable to this account.' });
    }
    if (optionIndices.some((index) => index >= Number(poll.option_count))) {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, msg: 'Choose valid poll options.' });
    }
    if (!poll.allow_multiple_options && optionIndices.length > 1) {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, msg: 'This poll allows one option per voter.' });
    }

    const isExpired = Boolean(poll.expired);
    const isInactive = Boolean(poll.inactive);
    if (isExpired || isInactive) {
      const endedReason = isExpired ? 'expiry' : 'inactivity';
      await client.query(`
        UPDATE bubble_posts
        SET poll_ended_reason = $2,
            expires_at = NOW() + ($3::int * INTERVAL '1 hour')
        WHERE id = $1
      `, [poll.post_id, endedReason, POLL_END_DISPLAY_HOURS]);
      await client.query('DELETE FROM bubble_post_polls WHERE post_id = $1', [poll.post_id]);
      await client.query('COMMIT');
      return res.json({ ok: true, poll_state: null, ended_reason: endedReason });
    }

    const postId = String(poll.post_id);
    const voterKey = getPollVoterKey(postId, userId, poll.anonymous_voting);
    let countsAsActivity = optionIndices.length > 0;
    if (!optionIndices.length) {
      const { rowCount } = await client.query(
        'DELETE FROM bubble_post_poll_votes WHERE post_id = $1 AND voter_key = $2',
        [postId, voterKey],
      );
      countsAsActivity = Boolean(rowCount);
    } else {
      await client.query(`
        INSERT INTO bubble_post_poll_votes (post_id, voter_key, voter_id, option_indices)
        VALUES ($1, $2, $3, $4::smallint[])
        ON CONFLICT (post_id, voter_key) DO UPDATE
        SET voter_id = EXCLUDED.voter_id,
            option_indices = EXCLUDED.option_indices,
            updated_at = NOW()
      `, [postId, voterKey, poll.anonymous_voting ? null : userId, optionIndices]);
    }
    if (countsAsActivity) await client.query('UPDATE bubble_post_polls SET updated_at = NOW() WHERE post_id = $1', [postId]);
    if (countsAsActivity && poll.expires_at === null) {
      await client.query(`
        UPDATE bubble_posts
        SET expires_at = NOW() + (($2::int + $3::int / 24) * INTERVAL '1 day')
        WHERE id = $1
      `, [postId, POLL_INACTIVITY_DAYS, POLL_END_DISPLAY_HOURS]);
    }
    const [postWithPollState] = await attachBubblePollStates([{ id: postId, post_type: 'poll' }], userId, client);
    await client.query('COMMIT');
    return res.json({ ok: true, poll_state: postWithPollState.poll_state });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => undefined);
    return routeError(res, error, 500);
  } finally {
    client?.release();
  }
});

router.patch('/api/posts/:postId', VerifToken, async (req, res) => {
  const caption = typeof req.body?.caption === 'string' ? req.body.caption.trim() : null;
  if (caption === null) return res.status(400).json({ ok: false, msg: 'A post caption is required.' });
  if (caption.length > 5000) return res.status(400).json({ ok: false, msg: 'Keep the post under 5000 characters.' });
  let client;
  try {
    const userId = getUserId(req.user);
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows } = await client.query(`
      UPDATE bubble_posts bp
      SET caption = $2
      WHERE bp.id = $1
        AND bp.deleted_at IS NULL
        AND bp.expires_at > NOW()
        AND (
          (bp.author_id = $3 AND NOT EXISTS (
            SELECT 1 FROM bubble_user_sanctions sanction
            WHERE sanction.bubble_id = bp.bubble_id AND sanction.user_id = $3
              AND (sanction.action = 'banned' OR sanction.expires_at > NOW())
          ))
          OR EXISTS (
            SELECT 1
            FROM bubbles b
            LEFT JOIN bubble_members bm ON bm.bubble_id = b.id AND bm.user_id = $3
            WHERE b.id = bp.bubble_id
              AND (b.owner_id = $3 OR bm.role IN ('admin', 'moderator'))
              AND NOT EXISTS (
                SELECT 1 FROM bubble_user_sanctions sanction
                WHERE sanction.bubble_id = b.id AND sanction.user_id = $3
                  AND (sanction.action = 'banned' OR sanction.expires_at > NOW())
              )
          )
        )
      RETURNING bp.id, bp.bubble_id, bp.author_id, bp.caption
    `, [req.params.postId, caption, userId]);
    if (!rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, msg: 'Post not found or you cannot edit it.' });
    }
    if (extractMentionHandles(caption).length) {
      const { rows: bubbleNameRows } = await client.query('SELECT name FROM bubbles WHERE id = $1', [rows[0].bubble_id]);
      await notifyMentionedBubbleMembers(client, {
        text: caption,
        authorId: userId,
        bubbleId: rows[0].bubble_id,
        postId: rows[0].id,
        bubbleName: bubbleNameRows[0]?.name,
        context: 'post',
      });
    }
    await client.query('COMMIT');
    return res.json({ ok: true, post: rows[0] });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => undefined);
    return routeError(res, error, 500);
  } finally {
    client?.release();
  }
});

router.delete('/api/posts/:postId', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const { rows } = await pool.query(`
      WITH removed AS (
        UPDATE bubble_posts bp SET deleted_at = NOW()
        WHERE bp.id = $1 AND bp.deleted_at IS NULL AND bp.expires_at > NOW()
          AND (
            (bp.author_id = $2 AND NOT EXISTS (
              SELECT 1 FROM bubble_user_sanctions sanction
              WHERE sanction.bubble_id = bp.bubble_id AND sanction.user_id = $2
                AND (sanction.action = 'banned' OR sanction.expires_at > NOW())
            ))
            OR EXISTS (
              SELECT 1 FROM bubbles b
              LEFT JOIN bubble_members bm ON bm.bubble_id = b.id AND bm.user_id = $2
              WHERE b.id = bp.bubble_id
                AND (b.owner_id = $2 OR bm.role IN ('admin', 'moderator'))
                AND NOT EXISTS (
                  SELECT 1 FROM bubble_user_sanctions sanction
                  WHERE sanction.bubble_id = b.id AND sanction.user_id = $2
                    AND (sanction.action = 'banned' OR sanction.expires_at > NOW())
                )
            )
          )
        RETURNING bp.id, bp.attachments
      ), poll_cleanup AS (
        DELETE FROM bubble_post_polls poll
        USING removed
        WHERE poll.post_id = removed.id
        RETURNING poll.post_id
      )
      SELECT id, attachments FROM removed
    `, [req.params.postId, userId]);
    if (!rows.length) return res.status(404).json({ ok: false, msg: 'Post not found or you cannot delete it.' });
    let mediaCleanupFailures = 0;
    try {
      mediaCleanupFailures = await cleanupUnreferencedMedia(rows[0].attachments);
    } catch (error) {
      console.error('[bubble post media cleanup error]', error?.message || error);
      mediaCleanupFailures = 1;
    }
    return res.json({ ok: true, media_cleanup_failures: mediaCleanupFailures });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.post('/api/posts/:postId/reports', VerifToken, async (req, res) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
  if (!reason) return res.status(400).json({ ok: false, msg: 'A report reason is required.' });
  try {
    const userId = getUserId(req.user);
    const { rows } = await pool.query(`
      WITH reported AS (
        INSERT INTO bubble_post_reports (post_id, bubble_id, reporter_id, reason)
        SELECT bp.id, bp.bubble_id, $2, $3
        FROM bubble_posts bp
        JOIN bubbles b ON b.id = bp.bubble_id AND b.expires_at > NOW()
        WHERE bp.id = $1 AND bp.deleted_at IS NULL AND bp.expires_at > NOW()
          AND bp.author_id <> $2
          AND (b.visibility = 'public' OR EXISTS (
            SELECT 1 FROM bubble_members bm WHERE bm.bubble_id = b.id AND bm.user_id = $2
          ))
        ON CONFLICT (post_id, reporter_id) DO NOTHING
        RETURNING id, post_id, bubble_id
      ),
      hidden AS (
        INSERT INTO bubble_post_hides (user_id, post_id)
        SELECT $2, reported.post_id FROM reported
        ON CONFLICT (user_id, post_id) DO NOTHING
        RETURNING post_id
      )
      SELECT id, post_id, bubble_id FROM reported
    `, [req.params.postId, userId, reason]);
    if (!rows.length) {
      const { rows: existing } = await pool.query(
        'SELECT id FROM bubble_post_reports WHERE post_id = $1 AND reporter_id = $2',
        [req.params.postId, userId],
      );
      if (existing.length) {
        await pool.query(`
          INSERT INTO bubble_post_hides (user_id, post_id)
          VALUES ($1, $2)
          ON CONFLICT (user_id, post_id) DO NOTHING
        `, [userId, req.params.postId]);
        return res.json({ ok: true, alreadyReported: true });
      }
      return res.status(404).json({ ok: false, msg: 'Post not found or unavailable to this account.' });
    }
    try {
      const { rows: recipients } = await pool.query(`
        SELECT DISTINCT pt.token, pt.platform, b.name AS bubble_name, bp.author_id,
               COALESCE(NULLIF(bp.caption, ''), bp.poll_data->>'question') AS caption
        FROM bubble_post_reports pr
        JOIN bubble_posts bp ON bp.id = pr.post_id
        JOIN bubbles b ON b.id = pr.bubble_id
        JOIN bubble_members bm ON bm.bubble_id = b.id
        JOIN push_tokens pt ON pt.user_id = bm.user_id AND pt.token_kind = 'standard'
        WHERE pr.id = $1 AND bm.user_id <> $2 AND bm.user_id <> bp.author_id
          AND (b.owner_id = bm.user_id OR bm.role IN ('admin', 'moderator'))
      `, [rows[0].id, userId]);
      if (recipients.length) {
        const notificationResult = await sendBubbleReportNotification(
          recipients.map(({ token, platform }) => ({ token, platform })),
          {
            bubbleId: rows[0].bubble_id,
            postId: rows[0].post_id,
            bubbleName: recipients[0].bubble_name,
            postCaption: recipients[0].caption,
          },
        );
        if (notificationResult?.invalidTokens?.length) {
          await pool.query('DELETE FROM push_tokens WHERE token = ANY($1::text[])', [notificationResult.invalidTokens]);
        }
        if (notificationResult?.failedCount) console.error(`Bubble report push failed for ${notificationResult.failedCount} device(s).`);
      }
    } catch (notificationError) {
      console.error('[bubble report notification error]', notificationError);
    }
    return res.status(201).json({ ok: true });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.post('/api/posts/:postId/hide', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const { rows } = await pool.query(`
      INSERT INTO bubble_post_hides (user_id, post_id)
      SELECT $2, bp.id
      FROM bubble_posts bp
      JOIN bubbles b ON b.id = bp.bubble_id AND b.expires_at > NOW()
      WHERE bp.id = $1 AND bp.deleted_at IS NULL AND bp.expires_at > NOW()
        AND (b.visibility = 'public' OR EXISTS (
          SELECT 1 FROM bubble_members bm WHERE bm.bubble_id = b.id AND bm.user_id = $2
        ))
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users bu
          WHERE (bu.user_id = $2 AND bu.blocked_user_id = bp.author_id)
             OR (bu.user_id = bp.author_id AND bu.blocked_user_id = $2)
        )
      ON CONFLICT (user_id, post_id) DO NOTHING
      RETURNING post_id
    `, [req.params.postId, userId]);
    if (!rows.length) {
      const { rows: existing } = await pool.query(
        'SELECT 1 FROM bubble_post_hides WHERE user_id = $1 AND post_id = $2',
        [userId, req.params.postId],
      );
      if (existing.length) return res.json({ ok: true });
      return res.status(404).json({ ok: false, msg: 'Post not found or unavailable to this account.' });
    }
    return res.status(201).json({ ok: true });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

const getVisiblePostForUser = async (postId, userId) => {
  const { rows } = await pool.query(`
    SELECT bp.id, bp.author_id, b.id AS bubble_id, b.visibility,
           (b.owner_id = $2 OR EXISTS (
             SELECT 1 FROM bubble_members bm WHERE bm.bubble_id = b.id AND bm.user_id = $2
           )) AS is_member
    FROM bubble_posts bp
    JOIN bubbles b ON b.id = bp.bubble_id AND b.expires_at > NOW()
    WHERE bp.id = $1 AND bp.deleted_at IS NULL AND bp.expires_at > NOW()
      AND (b.visibility = 'public' OR b.owner_id = $2 OR EXISTS (
        SELECT 1 FROM bubble_members bm WHERE bm.bubble_id = b.id AND bm.user_id = $2
      ))
      AND NOT EXISTS (
        SELECT 1 FROM blocked_users bu
        WHERE (bu.user_id = $2 AND bu.blocked_user_id = bp.author_id)
           OR (bu.user_id = bp.author_id AND bu.blocked_user_id = $2)
      )
      AND NOT EXISTS (
        SELECT 1 FROM bubble_user_sanctions sanction
        WHERE sanction.bubble_id = b.id AND sanction.user_id = $2
          AND sanction.action = 'banned'
      )
  `, [postId, userId]);
  return rows[0] || null;
};

router.get('/api/posts/:postId/share-preview', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const post = await getVisiblePostForUser(req.params.postId, userId);
    if (!post || (req.query.bubbleId && String(post.bubble_id) !== String(req.query.bubbleId))) {
      return res.json({ ok: true, post: null });
    }
    const { rows } = await pool.query(`
      SELECT bp.id, bp.bubble_id, bp.caption, bubble.name AS bubble_name,
             author.name AS author_name, author.avatar AS author_avatar,
             CASE
               WHEN jsonb_typeof(bp.attachments) = 'array'
                 AND jsonb_array_length(bp.attachments) > 0
               THEN bp.attachments -> 0
               ELSE NULL
             END AS first_media
      FROM bubble_posts bp
      JOIN bubbles bubble ON bubble.id = bp.bubble_id
      JOIN users author ON author.id = bp.author_id
      WHERE bp.id = $1 AND bp.bubble_id = $2
        AND bp.deleted_at IS NULL AND bp.expires_at > NOW()
        AND NOT EXISTS (
          SELECT 1 FROM bubble_post_hides hidden
          WHERE hidden.user_id = $3 AND hidden.post_id = bp.id
        )
    `, [req.params.postId, post.bubble_id, userId]);
    return res.json({ ok: true, post: rows[0] || null });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.get('/api/posts/:postId/replies', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const post = await getVisiblePostForUser(req.params.postId, userId);
    if (!post) return res.status(404).json({ ok: false, msg: 'Post not found or unavailable to this account.' });
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 40, 1), MAX_PAGE_SIZE);
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
    const focusReplyId = !cursor && typeof req.query.focusReplyId === 'string' ? req.query.focusReplyId : null;
    if (focusReplyId && !uuidPattern.test(focusReplyId)) {
      return res.status(400).json({ ok: false, msg: 'Invalid comment ID.' });
    }
    const cursorParts = cursor?.split('|') || [];
    if (cursor && (cursorParts.length !== 2 || Number.isNaN(Date.parse(cursorParts[0])) || !uuidPattern.test(cursorParts[1]))) {
      return res.status(400).json({ ok: false, msg: 'Invalid reply cursor.' });
    }
    let focusRootId = null;
    if (focusReplyId) {
      const { rows: focusedRows } = await pool.query(`
        SELECT COALESCE(reply.thread_root_id, reply.id) AS root_id
        FROM bubble_post_replies reply
        WHERE reply.id = $1 AND reply.post_id = $2 AND reply.deleted_at IS NULL
      `, [focusReplyId, post.id]);
      focusRootId = focusedRows[0]?.root_id || null;
    }
    const { rows } = await pool.query(`
      SELECT reply.id, reply.post_id, reply.author_id, reply.reply_type, reply.body_text,
             reply.parent_reply_id, reply.thread_root_id, reply.attachment, reply.created_at,
             u.name AS author_name, u.qiktag AS author_qiktag, u.avatar AS author_avatar,
             (SELECT COUNT(*)::int FROM bubble_post_reply_likes likes WHERE likes.reply_id = reply.id) AS like_count,
             COALESCE((
               SELECT jsonb_agg(jsonb_build_object('reaction', grouped.reaction, 'count', grouped.count) ORDER BY grouped.count DESC)
               FROM (
                 SELECT reaction, COUNT(*)::int AS count
                 FROM bubble_post_reply_likes
                 WHERE reply_id = reply.id
                 GROUP BY reaction
               ) grouped
             ), '[]'::jsonb) AS reactions,
             (SELECT reaction FROM bubble_post_reply_likes mine WHERE mine.reply_id = reply.id AND mine.user_id = $4) AS my_reaction,
             EXISTS (SELECT 1 FROM bubble_post_reply_likes likes WHERE likes.reply_id = reply.id AND likes.user_id = $4) AS liked_by_me,
             EXISTS (SELECT 1 FROM bubble_post_reply_likes likes WHERE likes.reply_id = reply.id AND likes.user_id = $6) AS liked_by_creator,
             (SELECT COUNT(*)::int
              FROM bubble_post_replies child
              WHERE child.thread_root_id = reply.id AND child.deleted_at IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM blocked_users child_block
                  WHERE (child_block.user_id = $4 AND child_block.blocked_user_id = child.author_id)
                     OR (child_block.user_id = child.author_id AND child_block.blocked_user_id = $4)
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM bubble_post_replies child_target
                  JOIN blocked_users target_block ON (
                    (target_block.user_id = $4 AND target_block.blocked_user_id = child_target.author_id)
                    OR (target_block.user_id = child_target.author_id AND target_block.blocked_user_id = $4)
                  )
                  WHERE child_target.id = child.parent_reply_id
                )) AS reply_count
      FROM bubble_post_replies reply
      JOIN users u ON u.id = reply.author_id AND u.acc_status = 'active'
      WHERE reply.post_id = $1 AND reply.deleted_at IS NULL AND reply.parent_reply_id IS NULL
        AND ($2::timestamptz IS NULL OR (reply.created_at, reply.id) < ($2::timestamptz, $3::uuid))
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users bu
          WHERE (bu.user_id = $4 AND bu.blocked_user_id = reply.author_id)
             OR (bu.user_id = reply.author_id AND bu.blocked_user_id = $4)
        )
      ORDER BY CASE WHEN reply.id = $7::uuid THEN 0 ELSE 1 END,
               reply.created_at DESC, reply.id DESC
      LIMIT $5
    `, [post.id, cursorParts[0] || null, cursorParts[1] || null, userId, limit + 1, post.author_id, focusRootId]);
    const hasMore = rows.length > limit;
    const replies = hasMore ? rows.slice(0, limit) : rows;
    return res.json({
      ok: true,
      replies,
      replyCount: Number((await pool.query(
        `SELECT COUNT(*)::int AS count
         FROM bubble_post_replies reply
         WHERE reply.post_id = $1 AND reply.deleted_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM blocked_users blocked
             WHERE (blocked.user_id = $2 AND blocked.blocked_user_id = reply.author_id)
                OR (blocked.user_id = reply.author_id AND blocked.blocked_user_id = $2)
           )
           AND NOT EXISTS (
             SELECT 1
             FROM bubble_post_replies target
             JOIN blocked_users target_block ON (
               (target_block.user_id = $2 AND target_block.blocked_user_id = target.author_id)
               OR (target_block.user_id = target.author_id AND target_block.blocked_user_id = $2)
             )
             WHERE target.id = reply.parent_reply_id
           )`,
        [post.id, userId],
      )).rows[0]?.count || 0),
      nextCursor: hasMore ? `${new Date(replies[replies.length - 1].created_at).toISOString()}|${replies[replies.length - 1].id}` : null,
    });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.get('/api/replies/:replyId/thread', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const rootId = req.params.replyId;
    if (!uuidPattern.test(rootId)) return res.status(400).json({ ok: false, msg: 'Invalid comment ID.' });
    const { rows: rootRows } = await pool.query(`
      SELECT id, post_id
      FROM bubble_post_replies
      WHERE id = $1 AND parent_reply_id IS NULL AND deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users blocked
          WHERE (blocked.user_id = $2 AND blocked.blocked_user_id = bubble_post_replies.author_id)
             OR (blocked.user_id = bubble_post_replies.author_id AND blocked.blocked_user_id = $2)
        )
    `, [rootId, userId]);
    if (!rootRows[0]) return res.status(404).json({ ok: false, msg: 'Comment thread not found.' });
    const post = await getVisiblePostForUser(rootRows[0].post_id, userId);
    if (!post) return res.status(404).json({ ok: false, msg: 'Comment thread not found.' });

    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 3, 1), 20);
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
    const focusReplyId = !cursor && typeof req.query.focusReplyId === 'string' ? req.query.focusReplyId : null;
    if (focusReplyId && !uuidPattern.test(focusReplyId)) {
      return res.status(400).json({ ok: false, msg: 'Invalid reply ID.' });
    }
    const cursorParts = cursor?.split('|') || [];
    if (cursor && (cursorParts.length !== 2 || Number.isNaN(Date.parse(cursorParts[0])) || !uuidPattern.test(cursorParts[1]))) {
      return res.status(400).json({ ok: false, msg: 'Invalid reply cursor.' });
    }
    const { rows } = await pool.query(`
      SELECT reply.id, reply.post_id, reply.author_id, reply.parent_reply_id,
             reply.thread_root_id, reply.reply_type, reply.body_text, reply.attachment,
             reply.created_at, author.name AS author_name, author.qiktag AS author_qiktag,
             author.avatar AS author_avatar, target.author_id AS reply_to_author_id,
             target_author.name AS reply_to_author_name,
             (SELECT COUNT(*)::int FROM bubble_post_reply_likes likes WHERE likes.reply_id = reply.id) AS like_count,
             COALESCE((
               SELECT jsonb_agg(jsonb_build_object('reaction', grouped.reaction, 'count', grouped.count) ORDER BY grouped.count DESC)
               FROM (
                 SELECT reaction, COUNT(*)::int AS count
                 FROM bubble_post_reply_likes
                 WHERE reply_id = reply.id
                 GROUP BY reaction
               ) grouped
             ), '[]'::jsonb) AS reactions,
             (SELECT reaction FROM bubble_post_reply_likes mine WHERE mine.reply_id = reply.id AND mine.user_id = $4) AS my_reaction,
             EXISTS (SELECT 1 FROM bubble_post_reply_likes likes WHERE likes.reply_id = reply.id AND likes.user_id = $4) AS liked_by_me,
             EXISTS (SELECT 1 FROM bubble_post_reply_likes likes WHERE likes.reply_id = reply.id AND likes.user_id = $6) AS liked_by_creator
      FROM bubble_post_replies reply
      JOIN users author ON author.id = reply.author_id AND author.acc_status = 'active'
      JOIN bubble_post_replies target ON target.id = reply.parent_reply_id
      LEFT JOIN users target_author ON target_author.id = target.author_id
      WHERE reply.thread_root_id = $1 AND reply.deleted_at IS NULL
        AND ($2::timestamptz IS NULL OR (reply.created_at, reply.id) > ($2::timestamptz, $3::uuid))
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users bu
          WHERE (bu.user_id = $4 AND bu.blocked_user_id = reply.author_id)
             OR (bu.user_id = reply.author_id AND bu.blocked_user_id = $4)
        )
        AND NOT EXISTS (
          SELECT 1
          FROM bubble_post_replies target_reply
          JOIN blocked_users target_block ON (
            (target_block.user_id = $4 AND target_block.blocked_user_id = target_reply.author_id)
            OR (target_block.user_id = target_reply.author_id AND target_block.blocked_user_id = $4)
          )
          WHERE target_reply.id = reply.parent_reply_id
        )
      ORDER BY CASE WHEN reply.id = $7::uuid THEN 0 ELSE 1 END,
               reply.created_at ASC, reply.id ASC
      LIMIT $5
    `, [rootId, cursorParts[0] || null, cursorParts[1] || null, userId, limit + 1, post.author_id, focusReplyId]);
    const hasMore = rows.length > limit;
    const replies = hasMore ? rows.slice(0, limit) : rows;
    return res.json({
      ok: true,
      replies,
      nextCursor: hasMore ? `${new Date(replies[replies.length - 1].created_at).toISOString()}|${replies[replies.length - 1].id}` : null,
    });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.post('/api/posts/:postId/replies', VerifToken, async (req, res) => {
  const replyType = req.body?.reply_type;
  const bodyText = typeof req.body?.body_text === 'string' ? req.body.body_text.trim() : '';
  if (!['text', 'photo', 'sticker', 'gif'].includes(replyType) || bodyText.length > 1000) {
    return res.status(400).json({ ok: false, msg: 'Choose text, a photo, a sticker, or a GIF and keep text under 1000 characters.' });
  }
  let attachment = null;
  if (replyType === 'text') {
    if (!bodyText || req.body?.attachment) return res.status(400).json({ ok: false, msg: 'Write text for a text reply.' });
  } else {
    try {
      const parsed = parseAttachments([req.body?.attachment]);
      attachment = parsed[0];
      const expectedType = replyType === 'photo' ? 'image' : replyType;
      if (attachment.type !== expectedType) throw new Error('The selected reply media does not match its reply type.');
      if (replyType === 'photo') await ensureMediaOwnership([attachment], getUserId(req.user));
    } catch (error) {
      return res.status(400).json({ ok: false, msg: error.message || 'Invalid reply media.' });
    }
  }
  if (!bodyText && !attachment) return res.status(400).json({ ok: false, msg: 'Add text or media before sending your reply.' });
  const parentReplyId = req.body?.parent_reply_id == null || req.body.parent_reply_id === ''
    ? null
    : String(req.body.parent_reply_id);
  if (parentReplyId && !uuidPattern.test(parentReplyId)) {
    return res.status(400).json({ ok: false, msg: 'Invalid parent comment ID.' });
  }
  try {
    const userId = getUserId(req.user);
    const post = await getVisiblePostForUser(req.params.postId, userId);
    if (!post) return res.status(404).json({ ok: false, msg: 'Post not found or unavailable to this account.' });
    if (!post.is_member) return res.status(403).json({ ok: false, msg: 'Join this bubble before replying.' });
    const sanction = await getActiveBubbleSanction(post.bubble_id, userId);
    if (sanction) return res.status(403).json({ ok: false, msg: 'You are suspended from this bubble until your suspension ends.' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let threadRootId = null;
      let parentAuthorId = null;
      if (parentReplyId) {
        const { rows: targetRows } = await client.query(`
          SELECT id, post_id, thread_root_id, author_id
          FROM bubble_post_replies
          WHERE id = $1 AND post_id = $2 AND deleted_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM blocked_users blocked
              WHERE (blocked.user_id = $3 AND blocked.blocked_user_id = bubble_post_replies.author_id)
                 OR (blocked.user_id = bubble_post_replies.author_id AND blocked.blocked_user_id = $3)
            )
          FOR SHARE
        `, [parentReplyId, post.id, userId]);
        if (!targetRows[0]) {
          await client.query('ROLLBACK');
          return res.status(404).json({ ok: false, msg: 'The comment you are replying to is unavailable.' });
        }
        parentAuthorId = String(targetRows[0].author_id);
        threadRootId = targetRows[0].thread_root_id || targetRows[0].id;
        const { rows: rootRows } = await client.query(`
          SELECT id FROM bubble_post_replies
          WHERE id = $1 AND post_id = $2 AND parent_reply_id IS NULL AND deleted_at IS NULL
          FOR SHARE
        `, [threadRootId, post.id]);
        if (!rootRows[0]) {
          await client.query('ROLLBACK');
          return res.status(404).json({ ok: false, msg: 'The comment thread is unavailable.' });
        }
      }
      const { rows } = await client.query(`
        INSERT INTO bubble_post_replies (post_id, author_id, parent_reply_id, thread_root_id, reply_type, body_text, attachment)
        VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
        RETURNING id
      `, [post.id, userId, parentReplyId, threadRootId, replyType, bodyText, attachment ? JSON.stringify(attachment) : null]);
      const { rows: replyRows } = await client.query(`
        SELECT reply.id, reply.post_id, reply.author_id, reply.reply_type, reply.body_text,
               reply.parent_reply_id, reply.thread_root_id, reply.attachment, reply.created_at,
               u.name AS author_name, u.qiktag AS author_qiktag, u.avatar AS author_avatar,
               target.author_id AS reply_to_author_id, target_user.name AS reply_to_author_name,
               0::int AS like_count, '[]'::jsonb AS reactions, NULL::text AS my_reaction,
               false AS liked_by_me, false AS liked_by_creator
        FROM bubble_post_replies reply
        JOIN users u ON u.id = reply.author_id
        LEFT JOIN bubble_post_replies target ON target.id = reply.parent_reply_id
        LEFT JOIN users target_user ON target_user.id = target.author_id
        WHERE reply.id = $1
      `, [rows[0].id]);
      await notifyCommentParticipants(client, {
        postId: post.id,
        bubbleId: post.bubble_id,
        postAuthorId: String(post.author_id),
        authorId: userId,
        replyId: rows[0].id,
        parentAuthorId,
      });
      if (extractMentionHandles(bodyText).length) {
        const { rows: bubbleNameRows } = await client.query('SELECT name FROM bubbles WHERE id = $1', [post.bubble_id]);
        await notifyMentionedBubbleMembers(client, {
          text: bodyText,
          authorId: userId,
          bubbleId: post.bubble_id,
          postId: post.id,
          replyId: rows[0].id,
          bubbleName: bubbleNameRows[0]?.name,
          context: 'comment',
        });
      }
      const { rows: countRows } = await client.query(
        'SELECT COUNT(*)::int AS count FROM bubble_post_replies WHERE post_id = $1 AND deleted_at IS NULL',
        [post.id],
      );
      await client.query('COMMIT');
      return res.status(201).json({ ok: true, reply: replyRows[0], replyCount: countRows[0]?.count || 0 });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    return routeError(res, error, error.message?.includes('owned by') || error.message?.includes('Uploaded media') ? 400 : 500);
  }
});

router.post('/api/replies/:replyId/reactions', VerifToken, async (req, res) => {
  const reaction = req.body?.reaction;
  if (reaction !== null && (typeof reaction !== 'string' || Array.from(reaction).length < 1 || Array.from(reaction).length > 8)) {
    return res.status(400).json({ ok: false, msg: 'Choose a valid reaction.' });
  }
  try {
    const userId = getUserId(req.user);
    const replyId = req.params.replyId;
    if (!uuidPattern.test(replyId)) return res.status(400).json({ ok: false, msg: 'Invalid comment ID.' });
    const { rows: replyRows } = await pool.query(`
      SELECT id, post_id
      FROM bubble_post_replies
      WHERE id = $1 AND deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users blocked
          WHERE (blocked.user_id = $2 AND blocked.blocked_user_id = bubble_post_replies.author_id)
             OR (blocked.user_id = bubble_post_replies.author_id AND blocked.blocked_user_id = $2)
        )
    `, [replyId, userId]);
    if (!replyRows[0]) return res.status(404).json({ ok: false, msg: 'Comment not found.' });
    const post = await getVisiblePostForUser(replyRows[0].post_id, userId);
    if (!post) return res.status(404).json({ ok: false, msg: 'Comment not found.' });
    if (!post.is_member) return res.status(403).json({ ok: false, msg: 'Join this bubble before reacting to comments.' });
    const sanction = await getActiveBubbleSanction(post.bubble_id, userId);
    if (sanction) return res.status(403).json({ ok: false, msg: 'You are suspended from this bubble until your suspension ends.' });

    if (reaction === null) {
      await pool.query('DELETE FROM bubble_post_reply_likes WHERE reply_id = $1 AND user_id = $2', [replyId, userId]);
    } else {
      await pool.query(`
        INSERT INTO bubble_post_reply_likes (reply_id, user_id, reaction)
        VALUES ($1, $2, $3)
        ON CONFLICT (reply_id, user_id) DO UPDATE SET reaction = EXCLUDED.reaction
      `, [replyId, userId, reaction]);
    }
    const { rows } = await pool.query(`
      SELECT COUNT(*)::int AS like_count,
             COALESCE(BOOL_OR(user_id = $2), false) AS liked_by_me,
             COALESCE(BOOL_OR(user_id = $3), false) AS liked_by_creator,
             (SELECT mine.reaction FROM bubble_post_reply_likes mine WHERE mine.reply_id = $1 AND mine.user_id = $2) AS my_reaction,
             COALESCE((
               SELECT jsonb_agg(jsonb_build_object('reaction', grouped.reaction, 'count', grouped.count) ORDER BY grouped.count DESC)
               FROM (
                 SELECT reaction, COUNT(*)::int AS count
                 FROM bubble_post_reply_likes
                 WHERE reply_id = $1
                 GROUP BY reaction
               ) grouped
             ), '[]'::jsonb) AS reactions
      FROM bubble_post_reply_likes
      WHERE reply_id = $1
    `, [replyId, userId, post.author_id]);
    return res.json({ ok: true, ...rows[0] });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.post('/api/replies/:replyId/like', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const replyId = req.params.replyId;
    if (!uuidPattern.test(replyId)) return res.status(400).json({ ok: false, msg: 'Invalid reply ID.' });
    const { rows: replyRows } = await pool.query(`
      SELECT id, post_id
      FROM bubble_post_replies
      WHERE id = $1 AND deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users blocked
          WHERE (blocked.user_id = $2 AND blocked.blocked_user_id = bubble_post_replies.author_id)
             OR (blocked.user_id = bubble_post_replies.author_id AND blocked.blocked_user_id = $2)
        )
    `, [replyId, userId]);
    if (!replyRows[0]) return res.status(404).json({ ok: false, msg: 'Comment not found.' });
    const post = await getVisiblePostForUser(replyRows[0].post_id, userId);
    if (!post) return res.status(404).json({ ok: false, msg: 'Comment not found.' });
    if (!post.is_member) return res.status(403).json({ ok: false, msg: 'Join this bubble before liking comments.' });
    const sanction = await getActiveBubbleSanction(post.bubble_id, userId);
    if (sanction) return res.status(403).json({ ok: false, msg: 'You are suspended from this bubble until your suspension ends.' });

    const liked = req.body?.liked === true;
    if (liked) {
      await pool.query(`
        INSERT INTO bubble_post_reply_likes (reply_id, user_id)
        VALUES ($1, $2)
        ON CONFLICT (reply_id, user_id) DO NOTHING
      `, [replyId, userId]);
    } else {
      await pool.query('DELETE FROM bubble_post_reply_likes WHERE reply_id = $1 AND user_id = $2', [replyId, userId]);
    }
    const { rows: aggregateRows } = await pool.query(`
      SELECT COUNT(*)::int AS like_count,
             COALESCE(BOOL_OR(user_id = $2), false) AS liked_by_me,
             COALESCE(BOOL_OR(user_id = $3), false) AS liked_by_creator
      FROM bubble_post_reply_likes
      WHERE reply_id = $1
    `, [replyId, userId, post.author_id]);
    return res.json({ ok: true, ...aggregateRows[0], liked: Boolean(aggregateRows[0]?.liked_by_me) });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.delete('/api/replies/:replyId', VerifToken, async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const userId = getUserId(req.user);
    await client.query('BEGIN');
    const { rows } = await client.query(`
      UPDATE bubble_post_replies reply
      SET deleted_at = NOW()
      FROM bubble_posts bp
      JOIN bubbles b ON b.id = bp.bubble_id AND b.expires_at > NOW()
      LEFT JOIN bubble_members manager ON manager.bubble_id = b.id AND manager.user_id = $2
      WHERE reply.id = $1 AND reply.post_id = bp.id AND reply.deleted_at IS NULL
        AND bp.deleted_at IS NULL AND bp.expires_at > NOW()
        AND (reply.author_id = $2 OR b.owner_id = $2 OR manager.role IN ('admin', 'moderator'))
      RETURNING reply.id, reply.post_id, reply.parent_reply_id
    `, [req.params.replyId, userId]);
    if (!rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, msg: 'Reply not found or you cannot delete it.' });
    }
    if (!rows[0].parent_reply_id) {
      await client.query(`
        UPDATE bubble_post_replies
        SET deleted_at = NOW()
        WHERE thread_root_id = $1 AND deleted_at IS NULL
      `, [rows[0].id]);
    }
    const { rows: countRows } = await client.query(
      'SELECT COUNT(*)::int AS count FROM bubble_post_replies WHERE post_id = $1 AND deleted_at IS NULL',
      [rows[0].post_id],
    );
    await client.query('COMMIT');
    return res.json({ ok: true, replyCount: countRows[0]?.count || 0 });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => undefined);
    return routeError(res, error, 500);
  } finally {
    client?.release();
  }
});

router.get('/api/posts/:postId/reactions', VerifToken, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const post = await getVisiblePostForUser(req.params.postId, userId);
    if (!post) return res.status(404).json({ ok: false, msg: 'Post not found or unavailable to this account.' });
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), MAX_PAGE_SIZE);
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
    const cursorParts = cursor?.split('|') || [];
    if (cursor && (cursorParts.length !== 2 || !cursorParts[0] || !cursorParts[1])) {
      return res.status(400).json({ ok: false, msg: 'Invalid reaction cursor.' });
    }
    const { rows } = await pool.query(`
      SELECT r.user_id, u.name, u.qiktag, u.avatar, r.reaction, r.created_at
      FROM bubble_post_reactions r
      JOIN users u ON u.id = r.user_id AND u.acc_status = 'active'
      WHERE r.post_id = $1
        AND ($2::timestamptz IS NULL OR (r.created_at, r.user_id) < ($2::timestamptz, $3::uuid))
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users bu
          WHERE (bu.user_id = $4 AND bu.blocked_user_id = r.user_id)
             OR (bu.user_id = r.user_id AND bu.blocked_user_id = $4)
        )
      ORDER BY r.created_at DESC, r.user_id DESC
      LIMIT $5
    `, [post.id, cursorParts[0] || null, cursorParts[1] || null, userId, limit + 1]);
    const hasMore = rows.length > limit;
    const reactions = hasMore ? rows.slice(0, limit) : rows;
    return res.json({
      ok: true,
      reactions,
      nextCursor: hasMore ? `${reactions[reactions.length - 1].created_at}|${reactions[reactions.length - 1].user_id}` : null,
    });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.post('/api/posts/:postId/reactions', VerifToken, async (req, res) => {
  const reaction = typeof req.body?.reaction === 'string' ? req.body.reaction.trim() : '';
  if (!reaction || reaction.length > 32) return res.status(400).json({ ok: false, msg: 'Choose a valid reaction.' });
  let client;
  try {
    const userId = getUserId(req.user);
    const access = await pool.query(`
      SELECT bp.bubble_id
      FROM bubble_posts bp
      JOIN bubble_members bm ON bm.bubble_id = bp.bubble_id AND bm.user_id = $2
      JOIN bubbles b ON b.id = bp.bubble_id AND b.expires_at > NOW()
      WHERE bp.id = $1 AND bp.deleted_at IS NULL AND bp.expires_at > NOW()
    `, [req.params.postId, userId]);
    if (!access.rowCount) return res.status(404).json({ ok: false, msg: 'Post not found.' });
    const sanction = await getActiveBubbleSanction(access.rows[0].bubble_id, userId);
    if (sanction) return res.status(403).json({ ok: false, msg: 'You are suspended from this bubble until your suspension ends.' });
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows: lockedPosts } = await client.query(`
      SELECT bp.expires_at, bp.author_id, bp.bubble_id, b.name AS bubble_name
      FROM bubble_posts bp
      JOIN bubbles b ON b.id = bp.bubble_id AND b.expires_at > NOW()
      WHERE bp.id = $1 AND bp.deleted_at IS NULL AND bp.expires_at > NOW()
      FOR UPDATE OF bp
    `, [req.params.postId]);
    if (!lockedPosts[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, msg: 'Post not found.' });
    }
    const { rows: existingRows } = await client.query(
      'SELECT reaction FROM bubble_post_reactions WHERE post_id = $1 AND user_id = $2 FOR UPDATE',
      [req.params.postId, userId],
    );
    const existingReaction = existingRows[0]?.reaction || null;
    let expiresAt;
    if (existingReaction === reaction) {
      await client.query(
        'DELETE FROM bubble_post_reactions WHERE post_id = $1 AND user_id = $2',
        [req.params.postId, userId],
      );
      const { rows: updatedPosts } = await client.query(`
        UPDATE bubble_posts SET expires_at = expires_at - INTERVAL '2 hours'
        WHERE id = $1 RETURNING expires_at
      `, [req.params.postId]);
      expiresAt = updatedPosts[0]?.expires_at;
    } else if (existingReaction) {
      await client.query(`
        UPDATE bubble_post_reactions SET reaction = $3, created_at = NOW()
        WHERE post_id = $1 AND user_id = $2
      `, [req.params.postId, userId, reaction]);
      expiresAt = lockedPosts[0].expires_at;
    } else {
      await client.query(`
        INSERT INTO bubble_post_reactions (post_id, user_id, reaction)
        VALUES ($1, $2, $3)
      `, [req.params.postId, userId, reaction]);
      const { rows: updatedPosts } = await client.query(`
        UPDATE bubble_posts SET expires_at = expires_at + INTERVAL '3 hours'
        WHERE id = $1 RETURNING expires_at
      `, [req.params.postId]);
      expiresAt = updatedPosts[0]?.expires_at;
    }
    const { rows } = await client.query(`
      SELECT reaction, COUNT(*)::int AS count
      FROM bubble_post_reactions
      WHERE post_id = $1
      GROUP BY reaction
      ORDER BY count DESC
      LIMIT 5
    `, [req.params.postId]);
    const { rows: countRows } = await client.query(
      'SELECT COUNT(*)::int AS count FROM bubble_post_reactions WHERE post_id = $1',
      [req.params.postId],
    );
    const likesCount = countRows[0]?.count || 0;
    if (!existingReaction && likesCount > 0 && likesCount % 5 === 0
      && String(lockedPosts[0].author_id) !== String(userId)) {
      const { rows: blockedRows } = await client.query(`
        SELECT 1 FROM blocked_users
        WHERE (user_id = $1 AND blocked_user_id = $2)
           OR (user_id = $2 AND blocked_user_id = $1)
        LIMIT 1
      `, [lockedPosts[0].author_id, userId]);
      if (!blockedRows.length) {
        const { rows: milestones } = await client.query(`
          INSERT INTO bubble_post_like_milestones (post_id, like_count)
          VALUES ($1, $2)
          ON CONFLICT (post_id, like_count) DO NOTHING
          RETURNING post_id
        `, [req.params.postId, likesCount]);
        if (milestones.length) {
          const { rows: likerRows } = await client.query('SELECT name FROM users WHERE id = $1', [userId]);
          const likerName = likerRows[0]?.name || 'Someone';
          const { rows: notificationRows } = await client.query(`
            INSERT INTO user_notifications
              (recipient_id, type, actor_id, bubble_id, post_id, title, body)
            VALUES ($1, 'bubble_like', $2, $3, $4, $5, $6)
            ON CONFLICT DO UPDATE SET
              actor_id = EXCLUDED.actor_id,
              title = EXCLUDED.title,
              body = EXCLUDED.body,
              created_at = NOW(),
              read_at = NULL
            RETURNING id
          `, [
            lockedPosts[0].author_id,
            userId,
            lockedPosts[0].bubble_id,
            req.params.postId,
            lockedPosts[0].bubble_name || 'Bubble',
            `liked your post. It now has ${likesCount} likes`,
          ]);
          if (notificationRows[0]) {
            const { rows: newLikeCountRows } = await client.query(`
              SELECT COUNT(*)::int + COALESCE((
                SELECT CASE WHEN job.sent_at IS NULL THEN job.like_count ELSE 0 END
                FROM user_notification_push_jobs job
                WHERE job.notification_id = $2
              ), 0) AS count
              FROM bubble_post_reactions reaction
              WHERE reaction.post_id = $1
                AND reaction.created_at > COALESCE(
                  (SELECT job.sent_at FROM user_notification_push_jobs job WHERE job.notification_id = $2),
                  (SELECT job.created_at FROM user_notification_push_jobs job WHERE job.notification_id = $2),
                  (SELECT milestone.created_at
                   FROM bubble_post_like_milestones milestone
                   WHERE milestone.post_id = $1 AND milestone.like_count < $3
                   ORDER BY milestone.like_count DESC LIMIT 1),
                  'epoch'::timestamptz
                )
            `, [req.params.postId, notificationRows[0].id, likesCount]);
            const newLikeCount = Math.max(1, Number(newLikeCountRows[0]?.count) || 0);
            await client.query(`
              INSERT INTO user_notification_push_jobs
                (notification_id, recipient_id, type, bubble_id, post_id, bubble_name, author_name, like_count)
              VALUES ($1, $2, 'bubble_like', $3, $4, $5, $6, $7)
              ON CONFLICT (notification_id) DO UPDATE SET
                attempts = 0, available_at = NOW(), locked_at = NULL, sent_at = NULL, dead_at = NULL, last_error = NULL,
                author_name = EXCLUDED.author_name, like_count = EXCLUDED.like_count
            `, [
              notificationRows[0].id,
              lockedPosts[0].author_id,
              lockedPosts[0].bubble_id,
              req.params.postId,
              lockedPosts[0].bubble_name || 'Bubble',
              likerName,
              newLikeCount,
            ]);
          }
        }
      }
    }
    await client.query('COMMIT');
    return res.json({
      ok: true,
      myReaction: existingReaction === reaction ? null : reaction,
      reactions: rows,
      post_likes_count: likesCount,
      expires_at: expiresAt,
    });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => undefined);
    return routeError(res, error, 500);
  } finally {
    client?.release();
  }
});

router.patch('/api/bubbles/:bubbleId/preferences', VerifToken, async (req, res) => {
  const fields = ['notifications_muted', 'crossfeed_muted', 'bubble_muted'];
  const updates = fields.filter((field) => typeof req.body?.[field] === 'boolean');
  if (!updates.length) return res.status(400).json({ ok: false, msg: 'No valid preference was provided.' });
  try {
    const userId = getUserId(req.user);
    const assignments = updates.map((field, index) => `${field} = $${index + 3}`).join(', ');
    const values = [req.params.bubbleId, userId, ...updates.map((field) => req.body[field])];
    const result = await pool.query(
      `UPDATE bubble_members SET ${assignments} WHERE bubble_id = $1 AND user_id = $2 RETURNING notifications_muted, crossfeed_muted, bubble_muted`,
      values,
    );
    if (!result.rowCount) return res.status(403).json({ ok: false, msg: 'Join this bubble to change its preferences.' });
    return res.json({ ok: true, preferences: result.rows[0] });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

router.post('/api/bubbles/:bubbleId/reports', VerifToken, async (req, res) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
  if (!reason) return res.status(400).json({ ok: false, msg: 'A report reason is required.' });
  try {
    const reporterId = getUserId(req.user);
    const result = await pool.query(`
      INSERT INTO bubble_reports (bubble_id, reporter_id, reason)
      SELECT b.id, u.id, $3
      FROM bubbles b
      JOIN users u ON u.id = $2
      WHERE b.id = $1 AND b.expires_at > NOW() AND b.owner_id <> $2
      ON CONFLICT (bubble_id, reporter_id) DO NOTHING
      RETURNING id, bubble_id
    `, [req.params.bubbleId, reporterId, reason]);
    if (!result.rowCount) return res.status(409).json({ ok: false, msg: 'You already reported this bubble.' });
    try {
      const { rows } = await pool.query(`
        SELECT b.name AS bubble_name, u.name AS reporter_name
        FROM bubbles b
        JOIN users u ON u.id = $2
        WHERE b.id = $1
      `, [req.params.bubbleId, reporterId]);
      if (!rows[0]) throw new Error('Bubble report details could not be loaded.');
      await sendBubbleReportToDeveloper({
        bubbleName: rows[0].bubble_name,
        reporterName: rows[0].reporter_name,
        bubbleId: req.params.bubbleId,
        reason,
      });
    } catch (notificationError) {
      console.error('[bubble report email notification error]', notificationError?.message || notificationError);
    }
    return res.status(201).json({ ok: true });
  } catch (error) {
    return routeError(res, error, 500);
  }
});

export default router;
