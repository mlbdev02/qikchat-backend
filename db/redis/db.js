import Redis from "ioredis";
import '../../config/env.js';

const redisUrl = process.env.REDIS_URL?.trim();

export const redis = redisUrl
  ? new Redis(redisUrl, { maxRetriesPerRequest: null })
  : new Redis({
      host: process.env.REDIS_HOST || '127.0.0.1',
      port: Number(process.env.REDIS_PORT || 6379),
      password: process.env.REDIS_PASSWORD || undefined,
      ...(process.env.REDIS_TLS === 'true' ? { tls: {} } : {}),
      maxRetriesPerRequest: null,
    });
