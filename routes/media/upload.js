import path from 'path';
import { randomUUID } from 'crypto';
import { Router } from 'express';
import VerifToken from '../../security/VerifJwt.js';
import { pool } from '../../db/db.js';
import {
  buildPublicMediaUrl,
  createB2DownloadUrl,
  createB2UploadUrl,
  deleteStoredMedia,
  deleteStoredMediaBatch,
  finalizeB2Upload,
  getUploadedMediaIdentifier,
  mediaSizeLimit,
} from '../../services/mediaStorage.js';
import { uploadedMediaIsReferenced } from '../../services/mediaReferences.js';

const router = Router();

const cleanupExpiredUploads = async () => {
  try {
    const { rows } = await pool.query(`
      SELECT media.filename
      FROM uploaded_media media
      WHERE (
        media.created_at < NOW() - INTERVAL '14 days'
        OR (media.filename LIKE 'pending/%' AND media.created_at < NOW() - INTERVAL '20 minutes')
        OR (media.filename LIKE 'message/pending/%' AND media.created_at < NOW() - INTERVAL '20 minutes')
        OR (media.filename LIKE 'bubble/pending/%' AND media.created_at < NOW() - INTERVAL '20 minutes')
      )
        AND (
          NOT (${uploadedMediaIsReferenced})
          OR (
            media.created_at < NOW() - INTERVAL '14 days'
            AND (
              media.filename LIKE 'message/media/%'
              OR (
                media.filename NOT LIKE 'bubble/%'
                AND (
                  EXISTS (
                    SELECT 1 FROM message_media_refs message_ref
                    WHERE message_ref.filename = media.filename
                  )
                  OR EXISTS (
                    SELECT 1 FROM pending_messages pending
                    WHERE POSITION(media.filename IN COALESCE(pending.attachments::text, '') || COALESCE(pending.content_url, '')) > 0
                  )
                )
              )
            )
            AND NOT EXISTS (SELECT 1 FROM users u WHERE u.avatar LIKE '%/' || media.filename)
            AND NOT EXISTS (SELECT 1 FROM chats c WHERE c.avatar LIKE '%/' || media.filename)
            AND NOT EXISTS (
              SELECT 1 FROM group_change_requests change_request
              WHERE change_request.status = 'pending'
                AND change_request.payload::text LIKE '%' || media.filename || '%'
            )
          )
        )
      ORDER BY media.created_at
      LIMIT 500
    `);
    if (!rows.length) return;
    const identifiers = rows.map(({ filename }) => filename);
    const results = await deleteStoredMediaBatch(identifiers);
    const deleted = results.filter(result => result.ok).map(result => result.identifier);
    if (deleted.length) await pool.query('DELETE FROM uploaded_media WHERE filename = ANY($1::text[])', [deleted]);
    for (const result of results.filter(item => !item.ok)) {
      console.error('[media cleanup error]', result.identifier, result.error?.message || result.error);
    }
  } catch (error) {
    console.error('[media cleanup error]', error);
  }
};

void cleanupExpiredUploads();
const cleanupTimer = setInterval(cleanupExpiredUploads, 60 * 60 * 1000);
cleanupTimer.unref?.();
globalThis.__qikchatCleanupUploads = cleanupExpiredUploads;

const getUploadName = (name, mimeType) => {
  const requestedExtension = path.extname(typeof name === 'string' ? name : '').toLowerCase();
  if (/^\.[a-z0-9]{1,10}$/.test(requestedExtension)) return requestedExtension;
  const knownExtensions = {
    'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp',
    'video/mp4': '.mp4', 'video/quicktime': '.mov', 'audio/mp4': '.m4a',
  };
  return knownExtensions[mimeType] || '';
};

router.post('/api/media/upload-url', VerifToken, async (req, res) => {
  try {
    if (!req.user) return res.status(401).json({ ok: false, msg: 'Unauthorized.' });

    const storageScope = req.body?.storageScope ?? 'default';
    if (!['default', 'bubble', 'message'].includes(storageScope)) {
      return res.status(400).json({ ok: false, msg: 'Unsupported media storage scope.' });
    }
    const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim().toLowerCase() : '';
    const mediaType = ['image', 'video', 'voice'].includes(req.body?.mediaType) ? req.body.mediaType : undefined;
    const size = Number(req.body?.size);
    const maxBytes = mediaSizeLimit(mimeType, mediaType);
    if (!maxBytes || !Number.isSafeInteger(size) || size <= 0 || size > maxBytes) {
      return res.status(400).json({ ok: false, msg: 'The selected media type or file size is not supported.' });
    }

    const extension = getUploadName(req.body?.name, mimeType);
    const keyPrefix = storageScope === 'bubble' ? 'bubble/' : storageScope === 'message' ? 'message/' : '';
    const temporaryKey = `${keyPrefix}pending/${randomUUID()}${extension}`;
    const signed = await createB2UploadUrl({ key: temporaryKey, mimeType, size });
    await pool.query('INSERT INTO uploaded_media(filename, owner_id) VALUES($1, $2)', [temporaryKey, String(req.user)]);
    return res.json({
      ok: true,
      provider: 'b2',
      filename: temporaryKey,
      uploadUrl: signed.uploadUrl,
      headers: signed.headers,
      expiresIn: signed.expiresIn,
    });
  } catch (error) {
    console.error('[media upload URL error]', error);
    return res.status(503).json({ ok: false, msg: 'Could not prepare your media for upload. Please try again.' });
  }
});

router.post('/api/media/download-url', VerifToken, async (req, res) => {
  const userId = typeof req.user === 'string'
    ? req.user
    : req.user?.id || req.user?.user_id || req.user?.sub;
  const messageId = req.body?.messageId;
  const mediaUrl = req.body?.mediaUrl;
  if (!userId) return res.status(401).json({ ok: false, msg: 'Unauthorized.' });
  if (typeof messageId !== 'string' || !messageId || messageId.length > 256
    || typeof mediaUrl !== 'string' || !mediaUrl || mediaUrl.length > 2048) {
    return res.status(400).json({ ok: false, msg: 'A message ID and media URL are required.' });
  }

  const filename = getUploadedMediaIdentifier(mediaUrl);
  if (!filename) return res.json({ ok: true, url: mediaUrl, signed: false });

  try {
    const { rows } = await pool.query(`
      SELECT media.filename, upload.filename AS uploaded_filename
      FROM chat_message_refs message
      JOIN chat_members member
        ON member.chat_id = message.chat_id
       AND member.user_id = $2
      JOIN message_media_refs media
        ON media.message_id = message.id
       AND media.sender_id = message.sender_id::text
       AND media.filename = $3
      LEFT JOIN uploaded_media upload ON upload.filename = media.filename
      WHERE message.id = $1
      LIMIT 1
    `, [messageId, userId, filename]);
    if (!rows.length) return res.status(404).json({ ok: false, msg: 'Media not found for this chat message.' });
    if (!rows[0].uploaded_filename) {
      return res.status(410).json({
        ok: false,
        code: 'MEDIA_EXPIRED',
        msg: 'This media is no longer available after 14 days.',
      });
    }

    const requestOrigin = `${req.protocol}://${req.get('host')}`;
    const isB2Media = filename.startsWith('media/') || filename.startsWith('message/media/');
    const url = isB2Media
      ? await createB2DownloadUrl(filename)
      : !filename.includes('/')
        ? `${requestOrigin}/uploads/${encodeURIComponent(filename)}`
        : null;
    if (!url) return res.status(404).json({ ok: false, msg: 'Media not found.' });
    return res.json({
      ok: true,
      url,
      signed: isB2Media,
      expiresIn: isB2Media ? 60 * 60 : null,
    });
  } catch (error) {
    console.error('[media download URL error]', error);
    return res.status(503).json({ ok: false, msg: 'Could not create a media download URL.' });
  }
});

router.post('/api/media/complete', VerifToken, async (req, res) => {
  const temporaryKey = typeof req.body?.filename === 'string' ? req.body.filename : '';
  try {
    if (!req.user) return res.status(401).json({ ok: false, msg: 'Unauthorized.' });
    if (!/^(?:(?:bubble|message)\/)?pending\/[a-f0-9-]+(?:\.[a-z0-9]{1,10})?$/i.test(temporaryKey)) {
      return res.status(400).json({ ok: false, msg: 'Invalid temporary media upload.' });
    }
    const { rows } = await pool.query(
      'SELECT filename FROM uploaded_media WHERE filename = $1 AND owner_id = $2',
      [temporaryKey, String(req.user)],
    );
    if (!rows.length) return res.status(404).json({ ok: false, msg: 'This temporary upload is unavailable.' });

    const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim().toLowerCase() : '';
    const mediaType = ['image', 'video', 'voice'].includes(req.body?.mediaType) ? req.body.mediaType : undefined;
    const maxBytes = mediaSizeLimit(mimeType, mediaType);
    if (!maxBytes) return res.status(400).json({ ok: false, msg: 'Unsupported media type.' });
    const extension = path.extname(temporaryKey).toLowerCase();
    const keyPrefix = temporaryKey.startsWith('bubble/') ? 'bubble/' : temporaryKey.startsWith('message/') ? 'message/' : '';
    const finalKey = `${keyPrefix}media/${randomUUID()}${extension}`;
    const size = await finalizeB2Upload({ temporaryKey, finalKey, maxBytes, mimeType });
    try {
      await pool.query('INSERT INTO uploaded_media(filename, owner_id) VALUES($1, $2)', [finalKey, String(req.user)]);
    } catch (error) {
      await deleteStoredMedia(finalKey).catch(() => undefined);
      throw error;
    }

    try {
      await deleteStoredMedia(temporaryKey);
      await pool.query('DELETE FROM uploaded_media WHERE filename = $1 AND owner_id = $2', [temporaryKey, String(req.user)]);
    } catch (error) {
      console.warn('[temporary media cleanup deferred]', temporaryKey, error?.message || error);
    }

    const requestOrigin = `${req.protocol}://${req.get('host')}`;
    const url = buildPublicMediaUrl(finalKey, requestOrigin);
    const type = mimeType.startsWith('image/') ? 'image' : mimeType.startsWith('audio/') ? 'voice' : 'video';
    console.info('[media uploaded]', { type, url });
    return res.json({
      ok: true,
      url,
      mimeType,
      type,
      size,
      filename: typeof req.body?.name === 'string' ? req.body.name.slice(0, 255) : path.basename(finalKey),
    });
  } catch (error) {
    console.error('[media upload completion error]', error);
    const status = error?.status || (error?.code ? 503 : 400);
    const message = status >= 500
      ? 'Could not finish uploading your media. Please try again.'
      : error.message || 'Could not finish uploading your media. Please try again.';
    return res.status(status).json({ ok: false, msg: message });
  }
});

export default router;
