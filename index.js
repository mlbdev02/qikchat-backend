import path from 'path';
import { fileURLToPath } from 'url';
import './config/env.js';
import express from 'express';
import cors from 'cors';
import registerRouter from './routes/auth/email/register.js';
import loginRoute from './routes/auth/email/login.js';
import authSessionsRoute from './routes/auth/sessions.js';
import chatCreateRoute from './routes/chat/create_chat.js';
import chatSettingsRoute from './routes/chat/settings.js';
import chatReqRoute from './routes/user/chat_request.js';
import userData from './routes/user/getInfo.js';
import qrRoute from './routes/qr.js';
import notificationsRoutes from './routes/request.js'
import mediaUploadRoute from './routes/media/upload.js';
import klipyRoute from './routes/media/klipy.js';
import pushRoute from './routes/push.js';
import callsRoute from './routes/calls.js';
import RegisterSocket from './sockets/chat/entry.js';
import { pool } from './db/db.js'
import http from 'http';
import { assertMigrationsApplied } from './db/migrations/index.js';
import parseCorsOrigins from './security/corsOrigins.js';
import chatGetRoute from './routes/chat/get_chat.js';
import chatActivitySyncRoute from './routes/chat/activity_sync.js';
import chatMessagesSyncRoute from './routes/chat/messages_sync.js';
import chatPreferencesRoute from './routes/chat/preferences.js';
import chatPollsRoute from './routes/chat/polls.js';
import bubblesRoute from './routes/bubbles.js';
import adminReportsRoute from './routes/adminReports.js';
import userNotificationsRoute from './routes/user_notifications.js';
import bugReportsRoute from './routes/bugReports.js';
import { startBubbleWorkers } from './services/bubbleJobs.js';
import { startChatRequestCleanup } from './services/chatRequestJobs.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 4000;
const server = http.createServer(app);

const allowedOrigins = parseCorsOrigins(process.env.CORS_ORIGINS || '');
app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
const corsMiddleware = cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) return callback(null, true);
    const error = new Error('Origin is not allowed by CORS.');
    error.code = 'CORS_ORIGIN_NOT_ALLOWED';
    error.origin = origin;
    return callback(error);
  },
});
app.use((req, res, next) => {
  const origin = req.get('origin');
  const requestOrigin = `${req.protocol}://${req.get('host')}`;
  if (origin && origin === requestOrigin) return next();
  return corsMiddleware(req, res, next);
});
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.get('/health/live', (_req, res) => res.status(200).json({ ok: true }));
app.use(registerRouter);
app.use(loginRoute);
app.use(authSessionsRoute);
app.use(chatReqRoute);
app.use(chatCreateRoute);
app.use(chatSettingsRoute);
app.use(notificationsRoutes);
app.use(userData);
app.use(qrRoute);
app.use(mediaUploadRoute);
app.use(klipyRoute);
app.use(pushRoute);
app.use(callsRoute);
app.use(chatGetRoute);
app.use(chatActivitySyncRoute);
app.use(chatMessagesSyncRoute);
app.use(chatPreferencesRoute);
app.use(chatPollsRoute);
app.use(bubblesRoute);
app.use(adminReportsRoute);
app.use(userNotificationsRoute);
app.use(bugReportsRoute);
app.use('/admin-reports', express.static(path.resolve(__dirname, '../web_report_pannel')));

const socketAdapterReady = RegisterSocket(server);

app.get('/health/ready', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    return res.status(200).json({ ok: true });
  } catch {
    return res.status(503).json({ ok: false });
  }
});

app.use((_req, res) => {
  res.status(404).json({ code: 404, msg: 'Route not found.' });
});

app.use((error, _req, res, _next) => {
  if (error?.code === 'CORS_ORIGIN_NOT_ALLOWED') {
    console.warn(`[CORS] Rejected origin "${error.origin}". Add the exact origin to CORS_ORIGINS.`);
    return res.status(403).json({ code: 403, msg: 'Origin is not allowed by CORS.' });
  }
  console.error('Unhandled request error:', error?.message || error);
  res.status(500).json({ code: 500, msg: 'Something went wrong.' });
});

void assertMigrationsApplied(pool)
  .then(async () => {
    await socketAdapterReady;
    startBubbleWorkers();
    startChatRequestCleanup();
    const expireTransit = globalThis.__qikchatExpireTransit;
    if (typeof expireTransit === 'function') void expireTransit();
    const expirePollMetadata = globalThis.__qikchatExpirePollMetadata;
    if (typeof expirePollMetadata === 'function') {
      void expirePollMetadata().catch((error) => console.error('Initial expired poll cleanup failed:', error));
    }
    server.listen(PORT)
  })
  .catch((error) => {
    console.error('Backend startup checks failed; server was not started:', error)
  })
