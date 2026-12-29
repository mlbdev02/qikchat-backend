import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, CopyObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const uploadsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../uploads');
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_VOICE_BYTES = 5 * 1024 * 1024;
const PRESIGNED_UPLOAD_SECONDS = 15 * 60;
const PRESIGNED_DOWNLOAD_SECONDS = 60 * 60;
const BUBBLE_KEY_PREFIX = 'bubble/';
const clientCache = new Map();

const storageScopeForKey = (key) => key.startsWith(BUBBLE_KEY_PREFIX) ? 'bubble' : 'default';

function b2Config(scope = 'default') {
  const bubble = scope === 'bubble';
  const prefix = bubble ? 'B2_BUBBLE_' : 'B2_';
  const sharedValue = (name) => process.env[`B2_${name}`];
  return {
    endpoint: process.env[`${prefix}ENDPOINT`] || (bubble ? sharedValue('ENDPOINT') : undefined),
    region: process.env[`${prefix}REGION`] || (bubble ? sharedValue('REGION') : undefined),
    bucket: process.env[`${prefix}BUCKET`],
    keyId: process.env[`${prefix}KEYID`] || (bubble ? sharedValue('KEYID') : undefined),
    applicationKey: process.env[`${prefix}APPLICATION_KEY`] || (bubble ? sharedValue('APPLICATION_KEY') : undefined),
    publicBaseUrl: process.env[`${prefix}PUBLIC_BASE_URL`],
  };
}

function getB2Client(scope = 'default') {
  const config = b2Config(scope);
  if (!config.endpoint || !config.region || !config.bucket || !config.keyId || !config.applicationKey) {
    throw new Error(`Backblaze B2 ${scope} storage settings are incomplete.`);
  }
  if (new URL(config.endpoint).protocol !== 'https:') {
    throw new Error('Backblaze B2 storage endpoints must use HTTPS.');
  }
  const cacheKey = JSON.stringify([config.endpoint, config.region, config.keyId, config.applicationKey]);
  let client = clientCache.get(cacheKey);
  if (!client) {
    client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: true,
      credentials: { accessKeyId: config.keyId, secretAccessKey: config.applicationKey },
    });
    clientCache.set(cacheKey, client);
  }
  return { client, config };
}

export function mediaSizeLimit(mimeType, mediaType) {
  if (mimeType.startsWith('video/')) return mediaType && mediaType !== 'video' ? 0 : MAX_VIDEO_BYTES;
  if (mimeType.startsWith('audio/')) return mediaType && mediaType !== 'voice' ? 0 : MAX_VOICE_BYTES;
  if (mimeType.startsWith('image/')) return mediaType && mediaType !== 'image' ? 0 : MAX_IMAGE_BYTES;
  if (mimeType === 'application/octet-stream') {
    if (mediaType === 'video') return MAX_VIDEO_BYTES;
    if (mediaType === 'voice') return MAX_VOICE_BYTES;
    if (mediaType === 'image') return MAX_IMAGE_BYTES;
  }
  return 0;
}

export function getUploadedMediaIdentifier(value) {
  if (typeof value !== 'string' || !value) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol)) return null;

  const localMatch = url.pathname.match(/^\/uploads\/([^/]+)$/);
  if (localMatch) {
    try {
      const filename = decodeURIComponent(localMatch[1]);
      return filename && filename !== '.' && filename !== '..' && !filename.includes('/') && !filename.includes('\\')
        ? filename
        : null;
    } catch {
      return null;
    }
  }

  for (const scope of ['default', 'bubble']) {
    const publicBase = b2Config(scope).publicBaseUrl;
    if (!publicBase) continue;
    try {
      const base = new URL(publicBase);
      const basePath = base.pathname.replace(/\/+$/, '');
      if (url.origin !== base.origin || !url.pathname.startsWith(`${basePath}/`)) continue;
      const encodedKey = url.pathname.slice(basePath.length + 1);
      const segments = encodedKey.split('/').map(segment => decodeURIComponent(segment));
      if (!segments.length || segments.some(segment => !segment || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\'))) return null;
      return segments.join('/');
    } catch {
      continue;
    }
  }
  return null;
}

export function buildPublicMediaUrl(key, requestOrigin) {
  if (!key.includes('/')) {
    if (!requestOrigin) throw new Error('A request origin is required for legacy local media URLs.');
    return `${requestOrigin}/uploads/${encodeURIComponent(key)}`;
  }
  const publicBase = b2Config(storageScopeForKey(key)).publicBaseUrl;
  if (!publicBase) throw new Error('Set the public base URL for the selected B2 media bucket.');
  if (new URL(publicBase).protocol !== 'https:') throw new Error('B2 public media URLs must use HTTPS.');
  return `${publicBase}/${key.split('/').map(segment => encodeURIComponent(segment)).join('/')}`;
}

export async function createB2UploadUrl({ key, mimeType, size }) {
  const { client, config } = getB2Client(storageScopeForKey(key));
  if (!config.publicBaseUrl) throw new Error('Set B2_PUBLIC_BASE_URL to the public bucket or CDN base URL.');
  if (new URL(config.publicBaseUrl).protocol !== 'https:') {
    throw new Error('B2_PUBLIC_BASE_URL must use HTTPS.');
  }
  const uploadUrl = await getSignedUrl(client, new PutObjectCommand({
    Bucket: config.bucket,
    Key: key,
    ContentType: mimeType,
    Metadata: { 'expected-size': String(size) },
  }), {
    expiresIn: PRESIGNED_UPLOAD_SECONDS,
    signableHeaders: new Set(['content-type']),
    unhoistableHeaders: new Set(['x-amz-meta-expected-size']),
  });
  return {
    uploadUrl,
    headers: { 'Content-Type': mimeType, 'x-amz-meta-expected-size': String(size) },
    expiresIn: PRESIGNED_UPLOAD_SECONDS,
  };
}

export async function createB2DownloadUrl(key) {
  const { client, config } = getB2Client(storageScopeForKey(key));
  return getSignedUrl(client, new GetObjectCommand({
    Bucket: config.bucket,
    Key: key,
  }), { expiresIn: PRESIGNED_DOWNLOAD_SECONDS });
}

export async function finalizeB2Upload({ temporaryKey, finalKey, maxBytes, mimeType }) {
  const temporaryScope = storageScopeForKey(temporaryKey);
  if (storageScopeForKey(finalKey) !== temporaryScope) throw new Error('Temporary and final media must use the same B2 bucket.');
  const { client, config } = getB2Client(temporaryScope);
  const object = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: temporaryKey }));
  const size = Number(object.ContentLength || 0);
  const expectedSize = Number(object.Metadata?.['expected-size'] || 0);
  if (!size) throw new Error('The uploaded file is empty or has not arrived yet.');
  if (size > maxBytes || size !== expectedSize) {
    await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: temporaryKey })).catch(() => undefined);
    const error = new Error(size > maxBytes ? 'The media file exceeds its size limit.' : 'The uploaded file size does not match the authorized upload.');
    error.status = size > maxBytes ? 413 : 400;
    throw error;
  }
  if (!object.ContentType || object.ContentType.toLowerCase() !== mimeType.toLowerCase()) {
    await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: temporaryKey })).catch(() => undefined);
    throw new Error('The uploaded media type does not match the selected file.');
  }

  await client.send(new CopyObjectCommand({
    Bucket: config.bucket,
    Key: finalKey,
    CopySource: `${config.bucket}/${temporaryKey.split('/').map(encodeURIComponent).join('/')}`,
    MetadataDirective: 'COPY',
  }));
  return size;
}

export async function deleteStoredMedia(identifier) {
  if (identifier.includes('/')) {
    const { client, config } = getB2Client(storageScopeForKey(identifier));
    await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: identifier }));
    return;
  }
  await fs.unlink(path.join(uploadsDir, identifier)).catch(error => {
    if (error?.code !== 'ENOENT') throw error;
  });
}

export async function deleteStoredMediaBatch(identifiers) {
  const unique = [...new Set(identifiers)];
  const outcomes = new Array(unique.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(10, unique.length) }, async () => {
    while (next < unique.length) {
      const index = next++;
      try {
        await deleteStoredMedia(unique[index]);
        outcomes[index] = { identifier: unique[index], ok: true };
      } catch (error) {
        outcomes[index] = { identifier: unique[index], ok: false, error };
      }
    }
  }));
  return outcomes;
}

