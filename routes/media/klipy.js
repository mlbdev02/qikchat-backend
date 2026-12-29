import express from 'express';
import VerifToken from '../../security/VerifJwt.js';

const router = express.Router();
const KLIPY_ENDPOINT = 'https://api.klipy.com/api/v1';

const isUrl = (value) => typeof value === 'string' && /^https?:\/\//i.test(value);

const findAssetUrl = (value, depth = 0) => {
  if (!value || depth > 4) return undefined;
  if (isUrl(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findAssetUrl(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof value !== 'object') return undefined;

  const preferredKeys = ['url', 'src', 'file', 'image_url', 'sticker_url', 'download_url', 'original', 'webp', 'png', 'gif'];
  for (const key of preferredKeys) {
    const found = findAssetUrl(value[key], depth + 1);
    if (found) return found;
  }
  for (const nested of Object.values(value)) {
    const found = findAssetUrl(nested, depth + 1);
    if (found) return found;
  }
  return undefined;
};

router.get('/api/klipy/search', VerifToken, async (req, res) => {
  const key = process.env.KLIPY_API_KEY;
  if (!key) return res.status(503).json({ ok: false, msg: 'Klipy is not configured. Add KLIPY_API_KEY to backend/.env and restart the server.' });

  const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
  const kind = req.query.kind === 'sticker' ? 'sticker' : 'gif';
  const page = query ? Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1) : 1;
  const perPage = query
    ? Math.min(50, Math.max(1, Number.parseInt(String(req.query.per_page || '30'), 10) || 30))
    : 30;
  try {
    const params = new URLSearchParams({
      page: String(page),
      per_page: String(perPage),
      contentfilter: 'high',
      ...(query ? { q: query } : {}),
    });
    const mediaType = kind === 'sticker' ? 'stickers' : 'gifs';
    const endpoint = `${KLIPY_ENDPOINT}/${encodeURIComponent(key)}/${mediaType}/${query ? 'search' : 'trending'}?${params}`;
    const response = await fetch(endpoint);
    const responseText = await response.text();
    let payload;
    try {
      payload = responseText ? JSON.parse(responseText) : {};
    } catch {
      payload = {};
    }
    if (!response.ok) {
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter) res.set('Retry-After', retryAfter);
      console.error('[klipy upstream error]', response.status, responseText);
      return res.status(response.status).json({
        ok: false,
        msg: response.status === 429
          ? 'Klipy rate limit reached. Try again later.'
          : 'Klipy search failed.',
      });
    }

    const rawResults = [
      payload,
      payload?.stickers,
      payload?.results,
      payload?.data?.data,
      payload?.data?.stickers,
      payload?.data?.results,
      payload?.data,
    ].find(Array.isArray) || [];
    const pagination = payload?.data?.data ? payload.data : payload;
    const hasNextPage = !query ? false : typeof pagination?.has_next === 'boolean'
      ? pagination.has_next
      : typeof pagination?.hasNextPage === 'boolean'
        ? pagination.hasNextPage
        : typeof pagination?.has_next_page === 'boolean'
          ? pagination.has_next_page
          : rawResults.length >= perPage;
    const results = rawResults.map((entry) => {
      const media = entry?.media_formats || entry?.media || entry?.images || entry?.file || {};
      const formats = [
        ...(media && typeof media === 'object' && typeof media.url === 'string' ? [media] : []),
        ...Object.values(media).filter((format) => format && typeof format === 'object' && typeof format.url === 'string'),
        ...Object.values(media).flatMap((format) => format && typeof format === 'object'
          ? Object.values(format).filter((nested) => nested && typeof nested === 'object' && typeof nested.url === 'string')
          : []),
      ];
      const preferred = ['webp_transparent', 'transparentwebp', 'webp', 'tinywebp', 'png', 'gif', 'tinygif', 'hd', 'md', 'sm'];
      const image = preferred.map((name) => media?.[name]).find((format) => format?.url)
        || formats.find((format) => /webp|png|gif/i.test(format.url))
        || formats[0] || {};
      const preview = preferred.map((name) => media?.[name]).find((format) => format?.url)
        || formats.find((format) => /webp|png|gif/i.test(format.url))
        || formats[0] || image;
      const fallbackUrl = findAssetUrl(entry);
      return {
        id: String(entry?.id || entry?.slug || Math.random()),
        url: image.url || fallbackUrl,
        preview: preview.url || fallbackUrl,
        width: Number(image.width || 0) || undefined,
        height: Number(image.height || 0) || undefined,
        kind,
      };
    }).filter((entry) => entry.url);

    return res.json({ ok: true, results, page, perPage, hasNextPage });
  } catch (error) {
    console.error('[klipy search error]', error);
    return res.status(502).json({ ok: false, msg: 'Unable to reach Klipy.' });
  }
});

export default router;
