import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(backendDir, '.env') });

export const jwtSecret = process.env.JWT_SECRET?.trim() || '';
export const isJwtSecretConfigured = Boolean(jwtSecret)
  && (process.env.NODE_ENV !== 'production' || Buffer.byteLength(jwtSecret, 'utf8') >= 32);
