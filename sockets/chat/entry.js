import { Server } from "socket.io";
import { createAdapter } from '@socket.io/redis-adapter';
import VerifToken from "../security/VerifToken.js";
import { redis } from "../../db/redis/db.js";
import { pool } from '../../db/db.js';
import { sendCallNotification, sendNativeCallEndedNotification } from '../../services/fcm.js';
import { enqueuePushDeliveryJobs, getForegroundDeviceIds } from '../../services/pushJobs.js';
import { createPrivateChat } from '../../controllers/create_chat.js';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { v5 as uuidv5 } from 'uuid';
import { getActivityParentMessageId, getChatEventPhase, insertPendingChatEvents, isChatStateEvent } from '../../services/chatEvents.js';
import { deleteStoredMedia, getUploadedMediaIdentifier } from '../../services/mediaStorage.js';
import parseCorsOrigins from '../../security/corsOrigins.js';

export default function RegisterSocket(server) {
  const CALL_EVENT_NAMESPACE = 'd0d8ed8f-882a-4e99-bad7-4b57ac14dca8';
  const WRITE_BATCH_SIZE = 200;
  const chunkArray = (items, size) => {
    const chunks = [];
    for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
    return chunks;
  };
  const mapWithConcurrency = async (items, limit, worker) => {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        await worker(items[index]);
      }
    }));
  };
  const allowedOrigins = parseCorsOrigins(process.env.CORS_ORIGINS || '');
  const hasBlockedPair = async (userId, otherUserId, client = pool) => {
    const { rows } = await client.query(`
      SELECT 1 FROM blocked_users
      WHERE (user_id = $1 AND blocked_user_id = $2)
         OR (user_id = $2 AND blocked_user_id = $1)
      LIMIT 1
    `, [userId, otherUserId]);
    return Boolean(rows[0]);
  };
  const io = new Server(server, {
    cors: {
      origin(origin, callback) {
        if (!origin || allowedOrigins.has(origin)) return callback(null, true);
        return callback(new Error('Origin is not allowed by CORS.'));
      },
    },
    maxHttpBufferSize: 10 * 1024 * 1024
  });
  const redisPubClient = redis.duplicate();
  const redisSubClient = redis.duplicate();
  const socketAdapterKey = process.env.SOCKET_IO_REDIS_KEY?.trim() || 'socket.io';
  redisPubClient.on('error', (error) => console.error('Socket.IO Redis publisher error:', error));
  redisSubClient.on('error', (error) => console.error('Socket.IO Redis subscriber error:', error));
  const adapterReady = Promise.all([redisPubClient.ping(), redisSubClient.ping()])
    .then(() => {
      io.adapter(createAdapter(redisPubClient, redisSubClient, { key: socketAdapterKey }));
    });
  // Attach a handler immediately; index.js awaits the same promise before listen().
  void adapterReady.catch((error) => console.error('Socket.IO Redis adapter failed to initialize:', error));
  globalThis.__qikchatIO = io;
  // Chat events are per-device transit queues, not an archive. Keep undelivered
  // envelopes for 14 days; newly registered device IDs do not inherit old queues.
  const expireTransit = () => Promise.all([
    pool.query("DELETE FROM pending_messages WHERE queued_at < NOW() - INTERVAL '14 days'"),
    pool.query("DELETE FROM pending_chat_events WHERE created_at < NOW() - INTERVAL '14 days'"),
  ]).catch((error) => console.error('Transit cleanup failed:', error));
  globalThis.__qikchatExpireTransit = expireTransit;
  const expiryTimer = setInterval(expireTransit, 60 * 60 * 1000);
  expiryTimer.unref?.();
  const expirePollMetadata = async () => {
    while (true) {
      const client = await pool.connect();
      let recipientIds = [];
      let expiredCount = 0;
      try {
        await client.query('BEGIN');
        const { rows: stalePolls } = await client.query(`
          SELECT message_id, chat_id,
            CASE WHEN expires_at IS NOT NULL
              AND expires_at <= (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
              THEN 'expiry' ELSE 'inactivity' END AS end_reason,
            (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT AS ended_at
          FROM chat_polls
          WHERE (expires_at IS NOT NULL AND expires_at <= (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT)
             OR updated_at <= NOW() - INTERVAL '14 days'
          ORDER BY updated_at ASC, message_id ASC
          LIMIT 100
          FOR UPDATE SKIP LOCKED
        `);
        if (!stalePolls.length) {
          await client.query('COMMIT');
          break;
        }
        expiredCount = stalePolls.length;
        const messageIds = stalePolls.map(({ message_id }) => String(message_id));
        const chatIds = [...new Set(stalePolls.map(({ chat_id }) => String(chat_id)))];
        await client.query('DELETE FROM chat_polls WHERE message_id = ANY($1::text[])', [messageIds]);
        await client.query('DELETE FROM pending_messages WHERE id = ANY($1::text[])', [messageIds]);
        await client.query(`
          DELETE FROM pending_chat_events
          WHERE event_name = 'poll:vote' AND payload->>'message_id' = ANY($1::text[])
        `, [messageIds]);

        const { rows: members } = await client.query(
          'SELECT chat_id, user_id FROM chat_members WHERE chat_id = ANY($1::uuid[])',
          [chatIds],
        );
        const pollsByChat = new Map();
        for (const poll of stalePolls) {
          const chatId = String(poll.chat_id);
          const chatPolls = pollsByChat.get(chatId) || [];
          chatPolls.push(poll);
          pollsByChat.set(chatId, chatPolls);
        }
        const events = members.flatMap((member) => {
          const chatId = String(member.chat_id);
          return (pollsByChat.get(chatId) || []).map((poll) => {
              const recipientId = String(member.user_id);
              return {
                recipientId,
                eventName: 'poll:ended',
                payload: {
                  message_id: String(poll.message_id),
                  chat_id: chatId,
                  end_reason: poll.end_reason,
                  ended_at: Number(poll.ended_at) || Date.now(),
                  toUser: recipientId,
                },
              };
            });
        });
        await insertPendingChatEvents(client, events);
        await client.query('COMMIT');
        recipientIds = [...new Set(events.map((event) => event.recipientId))];
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }

      const deliverPendingEvents = globalThis.__qikchatDeliverPendingEvents;
      if (typeof deliverPendingEvents === 'function') {
        for (const recipientId of recipientIds) void deliverPendingEvents(recipientId);
      }
      if (expiredCount < 100) break;
    }
  };
  globalThis.__qikchatExpirePollMetadata = expirePollMetadata;
  const pollExpiryTimer = setInterval(() => {
    void expirePollMetadata().catch((error) => console.error('Expired poll cleanup failed:', error));
  }, 60 * 1000);
  pollExpiryTimer.unref?.();

  const getChatNotificationPreview = (message) => {
    const fallback = 'Sent you a message'
    if (!message || message.deleted || message.command === 'delete') return fallback
    let metadata = message.content_url
    if (typeof metadata === 'string') {
      try { metadata = JSON.parse(metadata) } catch { metadata = null }
    }
    if (metadata?.whisper === true || metadata?.view_once === true) return fallback

    const type = String(message.type || 'text').toLowerCase()
    const content = typeof message.content === 'string' ? message.content.trim().replace(/\s+/g, ' ') : ''
    if (type === 'voice' || type === 'audio') return 'Voice message'
    if (type === 'sticker') return 'Sticker'
    if (type === 'gif') return 'GIF'
    if (type === 'poll') return content && !/^\[poll\]$/i.test(content) ? content : 'Poll'
    if (type === 'contact') return 'Contact'
    if (type === 'system' || type === 'call') return fallback

    const attachmentLabels = { image: 'Photo', photo: 'Photo', video: 'Video', gif: 'GIF', sticker: 'Sticker', voice: 'Voice message', audio: 'Audio', file: 'File', document: 'File' }
    const attachments = Array.isArray(message.attachments) ? message.attachments : []
    const mediaType = type === 'photo' ? 'image' : type
    if (['image', 'video', 'media'].includes(mediaType) || attachments.length) {
      const counts = new Map()
      for (const attachment of attachments) {
        const label = attachmentLabels[String(attachment?.type || '').toLowerCase()]
        if (label) counts.set(label, (counts.get(label) || 0) + 1)
      }
      if (!counts.size && mediaType !== 'media') counts.set(attachmentLabels[mediaType] || 'Media', 1)
      const mediaLabel = counts.size
        ? [...counts].map(([label, count]) => count > 1
            ? `${count} ${label === 'Photo' ? 'photos' : label === 'Video' ? 'videos' : label === 'GIF' ? 'GIFs' : label === 'Sticker' ? 'stickers' : `${label.toLowerCase()}s`}`
            : label).join(' and ')
        : 'Media'
      const hasCaption = content && !/^\[\d+\s+medias?\]$/i.test(content)
      return hasCaption ? `${content} · ${mediaLabel}` : mediaLabel
    }
    if (!content) return fallback
    const characters = Array.from(content)
    return characters.length > 140 ? `${characters.slice(0, 139).join('')}…` : content
  }

  const pushChatEvent = async (recipient, event) => {
    try {
      if (event.chatId) {
        const { rows: preferences } = await pool.query(
          'SELECT muted FROM chat_preferences WHERE user_id = $1 AND chat_id = $2',
          [recipient, event.chatId],
        );
        if (preferences[0]?.muted) return;
      }
      const { rows: preferenceRows } = await pool.query(
        'SELECT notification_preferences FROM users WHERE id = $1',
        [recipient],
      );
      const messagePreviewsEnabled = preferenceRows[0]?.notification_preferences?.message_previews === true;
      const hasDevice = Number.isInteger(Number(event.recipientDeviceId));
      const { rows } = await pool.query(
        hasDevice
          ? "SELECT token, platform FROM push_tokens WHERE user_id = $1 AND device_id = $2 AND token_kind = 'standard'"
          : "SELECT token, platform FROM push_tokens WHERE user_id = $1 AND token_kind = 'standard'",
        hasDevice ? [recipient, Number(event.recipientDeviceId)] : [recipient]
      );
      if (!rows.length) return;
      const targets = process.env.CHAT_PUSH_TEST_TOKEN
        ? [{ token: process.env.CHAT_PUSH_TEST_TOKEN, platform: 'android' }]
        : rows.map(({ token, platform }) => ({ token, platform }));
      await enqueuePushDeliveryJobs(targets.map(({ token, platform }) => ({
        dedupeKey: `message:${event.messageId}`,
        recipientId: recipient,
        deviceId: Number.isInteger(Number(event.recipientDeviceId)) ? Number(event.recipientDeviceId) : null,
        token,
        platform,
        type: 'message',
        payload: { ...event, messagePreviewsEnabled },
      })));
    } catch (error) { console.error('Chat push failed:', error); }
  };
  const getDeviceIdsForUsers = async (userIds) => {
    const normalizedIds = [...new Set(userIds.map(String))];
    if (!normalizedIds.length) return new Map();
    const { rows } = await pool.query(
      'SELECT user_id, device_id FROM chat_devices WHERE user_id = ANY($1::uuid[])',
      [normalizedIds],
    );
    const deviceIds = new Map(normalizedIds.map((userId) => [userId, []]));
    for (const row of rows) {
      const key = String(row.user_id);
      const devices = deviceIds.get(key) || [];
      devices.push(Number(row.device_id));
      deviceIds.set(key, devices);
    }
    return deviceIds;
  };
  const deliverMessageToRecipient = async (recipientId, message, deviceIds, event) => {
    const sockets = await io.in(String(recipientId)).fetchSockets();
    if (sockets.length) io.to(String(recipientId)).emit('message:receive', message);
    const registeredDeviceIds = [...new Set((deviceIds || []).map(Number).filter(Number.isSafeInteger))];
    const foregroundDeviceIds = await getForegroundDeviceIds(recipientId);
    const offlineDeviceIds = registeredDeviceIds.filter((deviceId) => !foregroundDeviceIds.has(deviceId));
    let pushEvent = event
    if (offlineDeviceIds.length || (!registeredDeviceIds.length && !sockets.length)) {
      const senderId = String(event.fromUser || message.sender_id || '')
      if (senderId) {
        const { rows: senders } = await pool.query('SELECT name, avatar FROM users WHERE id = $1', [senderId])
        if (senders[0]) {
          pushEvent = {
            ...event,
            senderName: senders[0].name || event.senderName,
            senderAvatar: senders[0].avatar || '',
            messagePreview: getChatNotificationPreview(message),
            messageTimestamp: Number(message.created_at) || Date.now(),
          }
        }
      }
      if (event.roomType === 'group' && event.chatId) {
        const { rows: groups } = await pool.query(
          'SELECT name, avatar FROM chats WHERE id = $1 AND type = \'group\' LIMIT 1',
          [event.chatId],
        )
        if (groups[0]) {
          pushEvent = {
            ...pushEvent,
            groupName: groups[0].name || 'Group chat',
            groupAvatar: groups[0].avatar || '',
          }
        }
      }
    }
    for (const recipientDeviceId of offlineDeviceIds) {
      await pushChatEvent(recipientId, { ...pushEvent, recipientDeviceId });
    }
    if (!registeredDeviceIds.length && !sockets.length) await pushChatEvent(recipientId, pushEvent);
  };
  const rememberMessageRef = async (message, chatId, roomType) => {
    await pool.query(`
      INSERT INTO chat_message_refs (id, chat_id, sender_id, room_type, created_at)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (id) DO UPDATE SET
        chat_id = EXCLUDED.chat_id,
        sender_id = EXCLUDED.sender_id,
        room_type = EXCLUDED.room_type,
        created_at = EXCLUDED.created_at
    `, [String(message.id), chatId, String(message.sender_id), roomType, Number(message.created_at) || Date.now()]);
  };
  // Device queues are intentionally not copied when a new device registers.
  const deliverChatEvent = async (event) => {
    const eventId = String(event.id);
    const { rows: earliestEvents } = await pool.query(`
      SELECT id
      FROM pending_chat_events
      WHERE recipient_id = $1 AND recipient_device_id = $2
      ORDER BY event_phase ASC, event_sequence ASC
      LIMIT 1
    `, [event.recipient_id, event.recipient_device_id || 1]);
    if (!earliestEvents.length) return true;
    if (String(earliestEvents[0].id) !== eventId) return false;

    if (!isChatStateEvent(event.event_name)) {
      for (const actorId of getActivityUserIds(event.payload)) {
        if (actorId !== String(event.recipient_id) && await hasBlockedPair(actorId, event.recipient_id)) return false;
      }
    }
    if (getChatEventPhase(event.event_name) === 1) {
      const { rows: pendingMessages } = await pool.query(
        'SELECT 1 FROM pending_messages WHERE toUser = $1 AND recipient_device_id = $2 LIMIT 1',
        [String(event.recipient_id), Number(event.recipient_device_id || 1)],
      );
      if (pendingMessages.length) return false;
    }
    const parentMessageId = getActivityParentMessageId(event.payload);
    if (getChatEventPhase(event.event_name) === 1 && parentMessageId) {
      const { rows: pendingParent } = await pool.query(
        'SELECT 1 FROM pending_messages WHERE id = $1 AND toUser = $2 AND recipient_device_id = $3 LIMIT 1',
        [parentMessageId, String(event.recipient_id), Number(event.recipient_device_id || 1)],
      );
      if (pendingParent.length) return false;
    }
    const sockets = await io.in(String(event.recipient_id)).fetchSockets();
    const target = sockets.find((candidate) => Number(candidate.deviceId || 1) === Number(event.recipient_device_id || 1));
    if (!target) return false;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(result);
      };
      const timeout = setTimeout(() => finish(false), 8000);
      target.emit(event.event_name, { ...event.payload, event_id: eventId }, async (ack = {}) => {
        if (!ack?.ok) {
          finish(false);
          return;
        }
        clearTimeout(timeout);
        try {
          await pool.query(
            'DELETE FROM pending_chat_events WHERE id = $1 AND recipient_id = $2 AND recipient_device_id = $3',
            [eventId, event.recipient_id, event.recipient_device_id || 1],
          );
          finish(true);
        } catch (error) {
          console.error('Could not acknowledge persisted chat event:', error);
          finish(false);
        }
      });
    });
  };
  globalThis.__qikchatDeliverChatEvent = deliverChatEvent;
  const activeActivityPumps = new Map();
  const requestedActivityPumps = new Set();
  const deliverPendingChatEvents = async (recipientId, requestedDeviceId) => {
    const normalizedRecipientId = String(recipientId);
    if (!Number.isSafeInteger(Number(requestedDeviceId)) || Number(requestedDeviceId) < 1) {
      const registered = await getDeviceIdsForUsers([normalizedRecipientId]);
      const devices = registered.get(normalizedRecipientId) || [];
      return Promise.all(devices.map((deviceId) => deliverPendingChatEvents(normalizedRecipientId, deviceId)));
    }
    const normalizedDeviceId = Number(requestedDeviceId);
    const pumpKey = `${normalizedRecipientId}:${normalizedDeviceId}`;
    const activePump = activeActivityPumps.get(pumpKey);
    if (activePump) {
      requestedActivityPumps.add(pumpKey);
      return activePump;
    }

    const pump = (async () => {
      do {
        requestedActivityPumps.delete(pumpKey);
        while (true) {
          const { rows } = await pool.query(`
            SELECT id, recipient_id, recipient_device_id, event_name, payload, event_phase, event_sequence
            FROM pending_chat_events
            WHERE recipient_id = $1 AND recipient_device_id = $2
            ORDER BY event_phase ASC, event_sequence ASC
            LIMIT 1
          `, [normalizedRecipientId, normalizedDeviceId]);
          const event = rows[0];
          if (!event) break;

          const delivered = await deliverChatEvent(event);
          if (delivered) continue;
          const sockets = await io.in(normalizedRecipientId).fetchSockets();
          const target = sockets.find((candidate) => Number(candidate.deviceId || 1) === normalizedDeviceId);
          if (target) target.emit('chat:activities:available');
          break;
        }
      } while (requestedActivityPumps.has(pumpKey));
    })().catch((error) => {
      console.error('Could not deliver queued chat activities:', error);
    }).finally(() => {
      activeActivityPumps.delete(pumpKey);
      if (requestedActivityPumps.has(pumpKey)) {
        void deliverPendingChatEvents(normalizedRecipientId, normalizedDeviceId);
      }
    });
    activeActivityPumps.set(pumpKey, pump);
    return pump;
  };
  globalThis.__qikchatDeliverPendingEvents = deliverPendingChatEvents;
  const getActivityActorId = (payload = {}) => {
    const actorId = payload.actor_id
      || payload.actorId
      || payload.sender_id
      || payload.user_id
      || payload.removedBy
      || payload.addedBy
      || payload.updatedBy
      || payload.requestedBy;
    return typeof actorId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(actorId)
      ? actorId
      : null;
  };
  const getActivityUserIds = (payload = {}) => {
    const values = [
      payload.actor_id,
      payload.actorId,
      payload.sender_id,
      payload.user_id,
      payload.removedBy,
      payload.addedBy,
      payload.updatedBy,
      payload.requestedBy,
      payload.target_id,
      payload.targetId,
      payload.memberId,
    ];
    return [...new Set(values.filter((value) =>
      typeof value === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value),
    ))];
  };
  const filterBlockedActivityEvents = async (events) => {
    const pairs = new Map();
    for (const event of events) {
      if (isChatStateEvent(event.eventName)) continue;
      for (const actorId of getActivityUserIds(event.payload)) {
        if (actorId !== String(event.recipientId)) {
          pairs.set(JSON.stringify([String(event.recipientId), actorId]), [String(event.recipientId), actorId]);
        }
      }
    }
    if (!pairs.size) return events;
    const pairValues = [...pairs.values()];
    const { rows } = await pool.query(`
      SELECT pair.recipient_id, pair.actor_id
      FROM unnest($1::uuid[], $2::uuid[]) AS pair(recipient_id, actor_id)
      WHERE EXISTS (
        SELECT 1 FROM blocked_users bu
        WHERE (bu.user_id = pair.recipient_id AND bu.blocked_user_id = pair.actor_id)
           OR (bu.user_id = pair.actor_id AND bu.blocked_user_id = pair.recipient_id)
      )
    `, [pairValues.map(([recipientId]) => recipientId), pairValues.map(([, actorId]) => actorId)]);
    const blockedPairs = new Set(rows.map(({ recipient_id, actor_id }) => JSON.stringify([String(recipient_id), String(actor_id)])));
    return events.filter((event) => getActivityUserIds(event.payload).every((actorId) =>
      !blockedPairs.has(JSON.stringify([String(event.recipientId), actorId])),
    ));
  };
  const queueChatEvents = async (events = [], { deliverLive = true } = {}) => {
    if (!events.length) return;

    const normalizedEvents = [];
    const dedupeIndexes = new Map();
    for (const entry of events) {
      const actorId = getActivityActorId(entry.payload);
      const clientEventId = typeof entry.payload?.client_event_id === 'string'
        ? entry.payload.client_event_id
        : null;
      const normalized = {
        ...entry,
        payload: actorId ? { ...entry.payload, actor_id: actorId } : entry.payload,
        clientEventId,
      };
      if (entry.eventName === 'group:message:read' && entry.payload?.msg_id && actorId) {
        normalized.dedupeKey = `group-read:${entry.payload.msg_id}:${actorId}`;
      } else if (entry.eventName === 'message:status' && entry.payload?.msg_id && actorId
        && typeof entry.payload?.status === 'string') {
        normalized.dedupeKey = `message-status:${entry.payload.msg_id}:${actorId}:${entry.payload.status}`;
      }
      if (clientEventId === null) {
        if (normalized.dedupeKey) {
          const dedupeKey = JSON.stringify([entry.recipientId, entry.eventName, normalized.dedupeKey]);
          const previousIndex = dedupeIndexes.get(dedupeKey);
          if (previousIndex === undefined) {
            dedupeIndexes.set(dedupeKey, normalizedEvents.length);
            normalizedEvents.push(normalized);
          } else {
            normalizedEvents[previousIndex] = normalized;
          }
          continue;
        }
        normalizedEvents.push(normalized);
        continue;
      }
      const dedupeKey = JSON.stringify([entry.recipientId, entry.eventName, clientEventId]);
      const previousIndex = dedupeIndexes.get(dedupeKey);
      if (previousIndex === undefined) {
        dedupeIndexes.set(dedupeKey, normalizedEvents.length);
        normalizedEvents.push(normalized);
      } else {
        normalizedEvents[previousIndex] = normalized;
      }
    }
    const unblockedEvents = await filterBlockedActivityEvents(normalizedEvents);
    if (!unblockedEvents.length) return;

    const client = await pool.connect();
    let insertedEvents = [];
    try {
      await client.query('BEGIN');
      insertedEvents = await insertPendingChatEvents(client, unblockedEvents.map((entry) => ({
        recipientId: entry.recipientId,
        recipientDeviceIds: entry.recipientDeviceIds,
        eventName: entry.eventName,
        payload: entry.payload,
        dedupeKey: entry.dedupeKey || entry.clientEventId,
      })));
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError) => console.error('Could not roll back queued chat activities:', rollbackError));
      throw error;
    } finally {
      client.release();
    }
    if (deliverLive) {
      const recipientDevices = [...new Map(insertedEvents.map((event) => [
        `${event.recipient_id}:${event.recipient_device_id}`,
        { recipientId: String(event.recipient_id), deviceId: Number(event.recipient_device_id) },
      ])).values()];
      void mapWithConcurrency(recipientDevices, 16, async ({ recipientId, deviceId }) => {
        await deliverPendingChatEvents(recipientId, deviceId);
      }).catch((error) => console.error('Could not start live chat activity delivery:', error));
    }
  };

  const queueChatEvent = async (recipientId, eventName, payload = {}, options) =>
    queueChatEvents([{ recipientId, eventName, payload }], options);
  globalThis.__qikchatQueueEvent = queueChatEvent;
  globalThis.__qikchatQueueEvents = queueChatEvents;

  const getOtherDeviceIds = async (userId, currentDeviceId) => {
    const normalizedUserId = String(userId);
    const deviceMap = await getDeviceIdsForUsers([normalizedUserId]);
    return (deviceMap.get(normalizedUserId) || [])
      .filter((deviceId) => Number(deviceId) !== Number(currentDeviceId));
  };

  const syncOwnMessageToOtherDevices = async (socket, message) => {
    const userId = String(socket.userId);
    const recipientDeviceIds = await getOtherDeviceIds(userId, socket.deviceId);
    if (!recipientDeviceIds.length) return;

    let peerData;
    if (message.room_type === 'private' && message.toUser) {
      const { rows } = await pool.query(
        'SELECT id, name, qiktag, avatar FROM users WHERE id = $1',
        [message.toUser],
      );
      if (rows[0]) peerData = rows[0];
    }

    const syncMessage = { ...message, self_device_sync: true };
    delete syncMessage.recipient_ids;
    delete syncMessage.group_members;
    await queueChatEvents([{
      recipientId: userId,
      recipientDeviceIds,
      eventName: 'message:sync',
      payload: peerData ? { ...syncMessage, peer_data: peerData } : syncMessage,
      dedupeKey: `self-message:${message.id}`,
    }]);
  };

  const notifyChatMembers = async (userId, event) => {
    const { rows } = await pool.query(`
      SELECT DISTINCT other_members.user_id
      FROM chat_members current_members
      JOIN chat_members other_members
        ON other_members.chat_id = current_members.chat_id
      JOIN users presence_owner ON presence_owner.id = current_members.user_id
      WHERE current_members.user_id = $1
        AND other_members.user_id <> $1
        AND ($2 NOT IN ('presence:online', 'presence:offline') OR presence_owner.online_status_visible = true)
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users bu
          WHERE (bu.user_id = $1 AND bu.blocked_user_id = other_members.user_id)
             OR (bu.user_id = other_members.user_id AND bu.blocked_user_id = $1)
        )
    `, [userId, event]);

    for (const member of rows) {
      io.to(member.user_id).emit(event, { user_id: userId });
    }
  };
  const PRESENCE_SOCKET_LEASE_MS = 60_000;
  const presenceSocketsKey = (userId) => `presence:sockets:${userId}`;
  const touchPresenceSocket = async (userId, socketId) => Number(await redis.eval(`
    local now = tonumber(ARGV[1])
    local lease = tonumber(ARGV[2])
    redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
    local existing = redis.call('ZCARD', KEYS[1])
    redis.call('ZADD', KEYS[1], now + lease, ARGV[3])
    redis.call('PEXPIRE', KEYS[1], lease * 2)
    redis.call('SET', KEYS[2], '1', 'PX', lease * 2)
    if existing == 0 then return 1 end
    return 0
  `, 2, presenceSocketsKey(userId), `online:${userId}`, Date.now(), PRESENCE_SOCKET_LEASE_MS, String(socketId))) === 1;
  const removePresenceSocket = async (userId, socketId) => Number(await redis.eval(`
    local now = tonumber(ARGV[1])
    local lease = tonumber(ARGV[2])
    redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
    local removed = redis.call('ZREM', KEYS[1], ARGV[3])
    local remaining = redis.call('ZCARD', KEYS[1])
    if remaining == 0 then
      redis.call('DEL', KEYS[2])
      redis.call('DEL', KEYS[1])
      if removed == 1 then return 1 end
      return 0
    end
    redis.call('SET', KEYS[2], '1', 'PX', lease * 2)
    return 0
  `, 2, presenceSocketsKey(userId), `online:${userId}`, Date.now(), PRESENCE_SOCKET_LEASE_MS, String(socketId))) === 1;
  const isUserOnline = async (userId) => Number(await redis.eval(`
    local now = tonumber(ARGV[1])
    local lease = tonumber(ARGV[2])
    redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
    local count = redis.call('ZCARD', KEYS[1])
    if count > 0 then
      redis.call('SET', KEYS[2], '1', 'PX', lease * 2)
    else
      redis.call('DEL', KEYS[2])
    end
    return count
  `, 2, presenceSocketsKey(userId), `online:${userId}`, Date.now(), PRESENCE_SOCKET_LEASE_MS)) > 0;
  const pendingMessages = {
    add: async (msg) => pool.query(
      'INSERT INTO pending_messages(id, chat_id, sender_id, toUser, room_type, content, type, content_url, voice_data, reply_to, attachments, status, status_at, created_at, disappearing_millisecs, queued_at, sender_device_id, recipient_device_id) ' +
        "VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'Delivered', $12, $13, $14, NOW(), $15, $16) " +
        'ON CONFLICT (id, toUser, recipient_device_id) DO NOTHING',
      [msg?.id, msg?.chat_id, msg?.sender_id, msg?.toUser, msg?.room_type, msg?.content, msg?.type, msg?.content_url, msg?.voice_data, msg?.reply_to, JSON.stringify(msg?.attachments || []), msg?.status_at, msg?.created_at, msg?.disappearing_millisecs, msg?.sender_device_id || null, msg?.recipient_device_id],
    ),
    addMany: async (messages) => {
      for (const batch of chunkArray(messages, WRITE_BATCH_SIZE)) {
        const params = [];
        const values = batch.map((msg) => {
          const offset = params.length;
          params.push(
            msg?.id, msg?.chat_id, msg?.sender_id, msg?.toUser, msg?.room_type,
            msg?.content, msg?.type, msg?.content_url, msg?.voice_data, msg?.reply_to,
            JSON.stringify(msg?.attachments || []), msg?.status_at, msg?.created_at,
            msg?.disappearing_millisecs, msg?.sender_device_id || null, msg?.recipient_device_id,
          );
          const fields = Array.from({ length: 16 }, (_, i) => '$' + (offset + i + 1));
          return '(' + fields.slice(0, 11).join(', ') + ", 'Delivered', " +
            fields.slice(11, 14).join(', ') + ', NOW(), ' + fields.slice(14).join(', ') + ')';
        });
        await pool.query(
          'INSERT INTO pending_messages(id, chat_id, sender_id, toUser, room_type, content, type, content_url, voice_data, reply_to, attachments, status, status_at, created_at, disappearing_millisecs, queued_at, sender_device_id, recipient_device_id) ' +
            'VALUES ' + values.join(', ') +
            ' ON CONFLICT (id, toUser, recipient_device_id) DO NOTHING',
          params,
        );
      }
    },
  };
  const getPollConfig = (msg) => {
    if (msg?.type !== 'poll') return null;
    let poll;
    try {
      poll = typeof msg.content_url === 'string' ? JSON.parse(msg.content_url) : msg.content_url;
    } catch {
      throw Object.assign(new Error('Poll payload is invalid.'), { code: 'invalid_poll' });
    }
    if (!Array.isArray(poll?.options) || poll.options.length < 2 || poll.options.length > 8
      || poll.options.some((option) => typeof option !== 'string' || !option.trim() || option.length > 120)) {
      throw Object.assign(new Error('Poll must have between two and eight valid options.'), { code: 'invalid_poll' });
    }
    const settings = poll?.settings || {};
    const expiresAt = settings.expiresAt == null ? null : settings.expiresAt;
    const now = Date.now();
    if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= now)) {
      throw Object.assign(new Error('Poll expiry must be in the future.'), { code: 'invalid_poll_expiry' });
    }
    return {
      options: poll.options,
      expiresAt,
      allowMultipleOptions: Boolean(settings.allowMultipleOptions),
      anonymousVoting: Boolean(settings.anonymousVoting),
    };
  };
  const rememberPollConfig = async (msg, chatId, config) => {
    if (!config || !msg?.id || !chatId) return;
    await pool.query(`
      INSERT INTO chat_polls (message_id, chat_id, sender_id, option_count, allow_multiple_options, anonymous_voting, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (message_id) DO NOTHING
    `, [String(msg.id), chatId, String(msg.sender_id), config.options.length, config.allowMultipleOptions, config.anonymousVoting, config.expiresAt]);
  };
  const getUploadedMediaFilenames = (msg) => {
    const urls = [
      ...(Array.isArray(msg?.attachments) ? msg.attachments.flatMap((attachment) => [attachment?.uri, attachment?.remote_uri]) : []),
    ];
    if (['image', 'video', 'voice'].includes(msg?.type) && msg?.content_url) {
      try {
        const payload = typeof msg.content_url === 'string' ? JSON.parse(msg.content_url) : msg.content_url;
        urls.push(payload?.uri);
      } catch {
        console.warn('Could not parse media metadata for media tracking.')
      }
    }
    return [...new Set(urls.filter((url) => typeof url === 'string')
      .map(getUploadedMediaIdentifier)
      .filter((filename) => typeof filename === 'string'))];
  };
  const trackMessageMedia = async (msg) => {
    const filenames = getUploadedMediaFilenames(msg);
    if (!filenames.length) return;
    await pool.query(
      'INSERT INTO message_media_refs(message_id, sender_id, filename) ' +
        'SELECT $1, $2, media.filename FROM uploaded_media media ' +
        'WHERE media.owner_id = $2 AND media.filename = ANY($3::text[]) ' +
        'ON CONFLICT DO NOTHING',
      [msg.id, msg.sender_id, filenames],
    );
  };

  const removeUnreferencedMessageMedia = async (messageId, senderId) => {
    const { rows } = await pool.query(
      'DELETE FROM message_media_refs WHERE message_id = $1 AND sender_id = $2 RETURNING filename',
      [messageId, senderId],
    );
    for (const { filename } of rows) {
      const { rows: references } = await pool.query(`
        SELECT 1 FROM message_media_refs WHERE filename = $1
        UNION ALL
        SELECT 1 FROM pending_messages
        WHERE POSITION($1 IN COALESCE(attachments::text, '') || COALESCE(content_url, '')) > 0
        LIMIT 1
      `, [filename]);
      if (references.length) continue;
      const { rows: ownedUploads } = await pool.query(
        'SELECT filename FROM uploaded_media WHERE filename = $1 AND owner_id = $2',
        [filename, senderId],
      );
      if (!ownedUploads.length) continue;
      try {
        await deleteStoredMedia(filename);
        await pool.query('DELETE FROM uploaded_media WHERE filename = $1 AND owner_id = $2', [filename, senderId]);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
  };

  const getGroupForMember = async (chatId, userId) => {
    const { rows } = await pool.query(`
      SELECT c.id AS chat_id, c.name, c.avatar, c.destructed_at
      FROM chats c
      JOIN chat_members current_member ON current_member.chat_id = c.id AND current_member.user_id = $2
      WHERE c.id = $1 AND c.type = 'group'
    `, [chatId, userId]);
    return rows[0] || null;
  };

  const deliverGroupMessage = async (socket, msg, ack) => {
    if (!socket.userId || !msg?.id || !msg?.chat_id) return typeof ack === 'function' && ack({ ok: false, code: 300 });
    if (msg.sender_id && String(msg.sender_id) !== String(socket.userId)) return typeof ack === 'function' && ack({ ok: false, code: 403 });
    if (!msg?.content && !msg?.attachments?.length && !msg?.voice_data) return typeof ack === 'function' && ack({ ok: false, code: 400 });
    const group = await getGroupForMember(msg.chat_id, socket.userId);
    if (!group) return typeof ack === 'function' && ack({ ok: false, code: 403 });
    if (group.destructed_at) return typeof ack === 'function' && ack({ ok: false, code: 'group_destructed' });
    const pollConfig = getPollConfig(msg);
    let whisperMetadata = null;
    if (msg.content_url) {
      try {
        const contentUrl = typeof msg.content_url === 'string' ? JSON.parse(msg.content_url) : msg.content_url;
        if (contentUrl?.whisper === true) whisperMetadata = contentUrl;
      } catch {
        console.warn('Could not parse whisper metadata.')
      }
    }
    let whisperRecipientIds = null;
    if (whisperMetadata) {
      const selectedIds = Array.isArray(msg.recipient_ids) ? msg.recipient_ids : whisperMetadata.recipient_ids;
      const selected = Array.isArray(selectedIds) ? [...new Set(selectedIds.map(String))] : [];
      if (!selected.length
        || selected.includes(String(socket.userId))) {
        return typeof ack === 'function' && ack({ ok: false, code: 400 });
      }
      const { rows: selectedMembers } = await pool.query(
        'SELECT user_id::text AS user_id FROM chat_members WHERE chat_id = $1 AND user_id::text = ANY($2::text[])',
        [group.chat_id, selected],
      );
      if (selectedMembers.length !== selected.length) {
        return typeof ack === 'function' && ack({ ok: false, code: 400 });
      }
      whisperRecipientIds = new Set(selected);
    }
    const message = {
      id: msg.id,
      sender_id: socket.userId,
      chat_id: group.chat_id,
      room_type: 'group',
      group_name: group.name,
      group_avatar: group.avatar,
      created_at: msg.created_at,
    };
    await rememberMessageRef({ ...msg, sender_id: socket.userId }, group.chat_id, 'group');
    await Promise.all([
      trackMessageMedia({ ...msg, sender_id: socket.userId }),
      rememberPollConfig(msg, group.chat_id, pollConfig),
    ]);

    const { rows: allowedRecipients } = await pool.query(`
      SELECT cm.user_id
      FROM chat_members cm
      WHERE cm.chat_id = $1
        AND cm.user_id <> $2
        AND NOT EXISTS (
          SELECT 1 FROM blocked_users bu
          WHERE (bu.user_id = $2 AND bu.blocked_user_id = cm.user_id)
             OR (bu.user_id = cm.user_id AND bu.blocked_user_id = $2)
        )
    `, [group.chat_id, socket.userId]);
    const recipientIds = allowedRecipients.map(({ user_id }) => String(user_id));
    const recipientDevices = await getDeviceIdsForUsers(recipientIds);
    for (const ids of chunkArray(recipientIds, WRITE_BATCH_SIZE)) {
      const messages = ids.map((memberId) => {
        const outgoing = { ...msg, ...message, toUser: memberId };
        delete outgoing.recipient_ids;
        delete outgoing.group_members;
        if (whisperMetadata) {
          const canView = whisperRecipientIds.has(memberId);
          const metadata = { ...whisperMetadata };
          delete metadata.recipient_ids;
          outgoing.content_url = canView
            ? JSON.stringify({ ...metadata, whisper: true, can_view: true })
            : JSON.stringify({ whisper: true, can_view: false });
          if (!canView) {
            outgoing.content = 'Whisper message';
            outgoing.type = 'text';
            outgoing.attachments = [];
            delete outgoing.voice_data;
          }
        }
        return outgoing;
      });
      const pendingRows = messages.flatMap((outgoing) => (recipientDevices.get(String(outgoing.toUser)) || []).map((deviceId) => ({
        ...outgoing,
        sender_device_id: socket.deviceId,
        recipient_device_id: deviceId,
      })));
      await pendingMessages.addMany(pendingRows);
      for (const outgoing of messages) {
        const memberId = String(outgoing.toUser);
        await deliverMessageToRecipient(
          memberId,
          outgoing,
          recipientDevices.get(memberId) || [],
          { type: 'message', chatId: outgoing.chat_id, fromUser: socket.userId, messageId: outgoing.id, roomType: 'group' },
        );
      }
    }
    await syncOwnMessageToOtherDevices(socket, {
      ...msg,
      ...message,
      sender_id: String(socket.userId),
      chat_id: group.chat_id,
      room_type: 'group',
    });
    if (typeof ack === 'function') ack({ ok: true, at: Date.now(), msg: msg.id });
    return true
  };

  io.on("connection", (socket) => {
    socket.once('disconnect', () => clearTimeout(socket.authExpiryTimer));
    // AUTH / CONNECTION
    socket.on("new_connection", async (connection, ack) => {
      try {
        const token = typeof connection === 'string' ? connection : connection?.token;
        const auth = await VerifToken(token);
        const userId = auth?.userId;
        if (!userId) {
          if (typeof ack === 'function') ack({ ok: false, code: auth?.reason || 'invalid_token' });
          return;
        }
        const { rows: account } = await pool.query(
          `SELECT acc_status, disabled_until <= NOW() AS disable_expired
           FROM users WHERE id = $1`,
          [userId],
        )
        if (!account[0] || (account[0].acc_status !== 'active' && !account[0].disable_expired)) {
          if (typeof ack === 'function') ack({ ok: false });
          return;
        }
        if (account[0].acc_status !== 'active') {
          await pool.query("UPDATE users SET acc_status = 'active', disabled_until = NULL WHERE id = $1", [userId])
        }
        const requestedDeviceId = Number(connection?.deviceId);
        socket.userId = userId;
        socket.authSessionId = auth.sessionId;
        clearTimeout(socket.authExpiryTimer);
        socket.authExpiryTimer = setTimeout(
          () => socket.disconnect(true),
          Math.max(0, auth.expiresAt - Date.now()),
        );
        socket.deviceId = Number.isSafeInteger(requestedDeviceId)
          && requestedDeviceId > 0 && requestedDeviceId <= 2_147_483_647
          ? requestedDeviceId
          : 1;
        socket.data.deviceId = socket.deviceId;
        socket.data.userId = userId;
        await pool.query(`
          INSERT INTO chat_devices (user_id, device_id, last_seen_at)
          VALUES ($1, $2, NOW())
          ON CONFLICT (user_id, device_id) DO UPDATE SET last_seen_at = NOW()
        `, [userId, socket.deviceId]);
        socket.join(String(userId));

        const activeCallForUser = await redis.get(`active_call:${userId}`);
        if (activeCallForUser) {
          const pendingCall = JSON.parse(activeCallForUser);
          const acceptedDeviceId = await redis.get(`active_call_accepted:${pendingCall.callId}`);
          const callEnded = await redis.exists(`active_call_terminal:${pendingCall.callId}`);
          const invitedDevices = Array.isArray(pendingCall.recipientDeviceIds)
            ? pendingCall.recipientDeviceIds.map(Number)
            : [];
          if (String(pendingCall.toUser) === String(userId)
            && invitedDevices.includes(Number(socket.deviceId))
            && !acceptedDeviceId
            && !callEnded
            && !(await hasBlockedPair(userId, pendingCall.fromUser))) {
            socket.emit('call:invite', { ...pendingCall, fromUser: pendingCall.fromUser });
          }
        }

        // Presence is account-level: announce only the first live device and
        // keep a short Redis lease for each socket in the shared Redis store.
        const becameOnline = await touchPresenceSocket(userId, socket.id);
        socket.presenceTracked = true;
        socket.presenceLeaseTimer = setInterval(() => {
          void touchPresenceSocket(userId, socket.id).then((wentOnline) => {
            if (wentOnline) return notifyChatMembers(userId, 'presence:online');
          }).catch((error) => console.error('Could not renew online presence:', error));
        }, Math.floor(PRESENCE_SOCKET_LEASE_MS / 3));
        socket.presenceLeaseTimer.unref?.();
        if (becameOnline) await notifyChatMembers(userId, "presence:online");
        if (typeof ack === 'function') ack({ ok: true, userId });
        void deliverPendingChatEvents(userId);
      } catch (err) {
        console.error("❌ auth error:", err);
        if (typeof ack === 'function') ack({ ok: false });
      }
    });

    socket.on("presence:check", async ({ user_id: targetUserId } = {}) => {
      if (!socket.userId || !targetUserId) return;
      const { rows: target } = await pool.query('SELECT online_status_visible FROM users WHERE id = $1', [targetUserId]);
      const online = await isUserOnline(targetUserId);
      const blocked = await hasBlockedPair(socket.userId, targetUserId);
      socket.emit("presence:status", {
        user_id: targetUserId,
        online: !blocked && online && target[0]?.online_status_visible !== false,
      });
    });

    const recentTypingByChat = new Map();
    socket.on("chat:typing", async (event) => {
      try {
        if (!socket.userId || !event?.chat_id || typeof event.typing !== 'boolean') return;
        const chatId = String(event.chat_id);
        const now = Date.now();
        const previous = recentTypingByChat.get(chatId);
        if (previous?.typing === event.typing &&
            (!event.typing || now - previous.at < 750)) return;

        const { rows: members } = await pool.query(
          'SELECT user_id FROM chat_members WHERE chat_id = $1',
          [event.chat_id],
        );
        if (!members.some(({ user_id }) => String(user_id) === String(socket.userId))) return;
        recentTypingByChat.set(chatId, { typing: event.typing, at: now });
        const payload = { chat_id: chatId, user_id: String(socket.userId), typing: event.typing };
        for (const { user_id: memberId } of members) {
          if (String(memberId) === String(socket.userId)) continue;
          const { rows: blocked } = await pool.query(`
            SELECT 1 FROM blocked_users
            WHERE (user_id = $1 AND blocked_user_id = $2)
               OR (user_id = $2 AND blocked_user_id = $1)
            LIMIT 1
          `, [socket.userId, memberId]);
          if (!blocked[0]) io.to(String(memberId)).emit('chat:typing', payload);
        }
      } catch (error) {
        console.error('Chat typing update failed:', error);
      }
    });

    // GROUP SEND: one authenticated request, server-side fan-out.
    socket.on('group:message:send', async (msg, ack) => {
      try {
        await deliverGroupMessage(socket, msg, ack);
      } catch (err) {
        console.error('❌ group send error:', err);
        if (typeof ack === 'function') ack({ ok: false, code: err?.code || 'persistence_failed' });
      }
    });

    socket.on('group:message:received', async (payload, ack) => {
      let client;
      try {
        const messageId = payload?.message_id;
        if (!socket.userId || !messageId) {
          if (typeof ack === 'function') ack({ ok: false, code: !socket.userId ? 'not_authenticated' : 'missing_message_id' });
          return;
        }
        client = await pool.connect();
        await client.query('BEGIN');
        const { rows: receivedRows, rowCount } = await client.query(`
          DELETE FROM pending_messages pm
          WHERE pm.id = $1 AND pm.toUser = $2 AND pm.room_type = 'group'
            AND pm.recipient_device_id = $3
          RETURNING pm.id, pm.chat_id, pm.sender_id, pm.room_type, pm.created_at
        `, [messageId, socket.userId, socket.deviceId || 1]);
        if (receivedRows[0]) {
          await client.query(`
            INSERT INTO chat_message_refs (id, chat_id, sender_id, room_type, created_at)
            VALUES ($1, $2, $3, 'group', $4)
            ON CONFLICT (id) DO NOTHING
          `, [receivedRows[0].id, receivedRows[0].chat_id, receivedRows[0].sender_id, Number(receivedRows[0].created_at) || Date.now()]);
        }
        await client.query('COMMIT');
        if (typeof ack === 'function') ack({ ok: true, removed: rowCount > 0 });
        if (rowCount) {
          socket.emit('chat:activities:available');
          void deliverPendingChatEvents(socket.userId);
        }
      } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => undefined);
        console.error('Could not acknowledge received group message:', error);
        if (typeof ack === 'function') ack({ ok: false, code: 'persistence_failed' });
      } finally {
        client?.release();
      }
    });

    // SEND PRIVATE MESSAGE
    socket.on("message:send", async (msg, ack) => {
      try {
        if (!socket.userId || !socket.deviceId) {
          return typeof ack === 'function' && ack({ ok: false });
        }

        // basic validation and sender binding for private messages
        const isUuid = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
        if (!msg?.id || !isUuid(msg?.chat_id) || !isUuid(msg?.toUser) || String(msg.toUser) === String(socket.userId) || (msg.sender_id && String(msg.sender_id) !== String(socket.userId))) {
          return typeof ack === 'function' && ack({ ok: false, code: 300 });
        }
        const { rows: blocked } = await pool.query(`
          SELECT user_id AS blocker_id, blocked_user_id AS blocked_id FROM blocked_users
          WHERE (user_id = $1 AND blocked_user_id = $2)
             OR (user_id = $2 AND blocked_user_id = $1)
          LIMIT 1
        `, [socket.userId, msg.toUser]);
        if (blocked[0]) return typeof ack === 'function' && ack({
          ok: false,
          code: 'USER_BLOCKED',
          blocker_id: String(blocked[0].blocker_id),
          blocked_id: String(blocked[0].blocked_id),
        });
        const pollConfig = getPollConfig(msg);
        // Plain message payloads are accepted after authentication.

        // The server is the source of truth for private-chat identity. Never trust
        // a client-generated chat_id when selecting the conversation.
        const { rows: membership } = await pool.query(`
          SELECT c.id FROM chats c
          WHERE c.type = 'private'
            AND (SELECT COUNT(DISTINCT member.user_id) FROM chat_members member WHERE member.chat_id = c.id) = 2
            AND EXISTS (SELECT 1 FROM chat_members sender WHERE sender.chat_id = c.id AND sender.user_id = $1)
            AND EXISTS (SELECT 1 FROM chat_members recipient WHERE recipient.chat_id = c.id AND recipient.user_id = $2)
          LIMIT 1
        `, [socket.userId, msg.toUser]);

        const canonicalChatId = membership[0]?.id || (await createPrivateChat(socket.userId, msg.toUser, msg.chat_id)).chatId;
        const message = { ...msg, id: msg.id, chat_id: canonicalChatId, sender_id: socket.userId, toUser: String(msg.toUser), room_type: 'private' };
        delete message.recipient_ids;
        await rememberMessageRef(message, canonicalChatId, 'private');
        await Promise.all([
          trackMessageMedia(message),
          rememberPollConfig(message, canonicalChatId, pollConfig),
        ]);
        const recipientDevices = await getDeviceIdsForUsers([String(msg.toUser)]);
        await pendingMessages.addMany((recipientDevices.get(String(msg.toUser)) || []).map((deviceId) => ({
          ...message,
          sender_device_id: socket.deviceId,
          recipient_device_id: deviceId,
        })));
        await pool.query(
          "INSERT INTO private_message_status (message_id, chat_id, sender_id, recipient_id, status, status_at) " +
            "VALUES ($1, $2, $3, $4, 'Sent', $5) ON CONFLICT (message_id) DO NOTHING",
          [message.id, canonicalChatId, socket.userId, msg.toUser, Date.now()],
        );
        await deliverMessageToRecipient(
          String(msg.toUser),
          message,
          recipientDevices.get(String(msg.toUser)) || [],
          { type: 'message', chatId: canonicalChatId, fromUser: socket.userId, messageId: msg.id, roomType: 'private' },
        );
        await syncOwnMessageToOtherDevices(socket, message);
        if (typeof ack === 'function') ack({ ok: true, at: Date.now(), msg: msg.id });
      } catch (err) {
        console.error("❌ send error:", err);
        typeof ack === 'function' && ack({
          ok: false,
          code: err?.code || 'persistence_failed',
          blocker_id: err?.blockerId,
          blocked_id: err?.blockedId,
        });
      }
    });

    // DELIVERED
    socket.on("message:delivered", async ({ msg_id, toUser, at, status }, ack) => {
      let client;
      try {
        if (!socket.userId || !socket.deviceId || !msg_id || !toUser || status !== 'Delivered') {
          if (typeof ack === 'function') ack({ ok: false });
          return;
        }
        if (await hasBlockedPair(socket.userId, toUser)) {
          if (typeof ack === 'function') ack({ ok: false, code: 'USER_BLOCKED' });
          return;
        }
        client = await pool.connect();
        await client.query('BEGIN');
        const { rows: receivedRows, rowCount } = await client.query(
          'DELETE FROM pending_messages WHERE id = $1 AND toUser = $2 AND sender_id = $3 AND recipient_device_id = $4 RETURNING id, chat_id, sender_id, room_type, created_at',
          [msg_id, socket.userId, toUser, socket.deviceId],
        );
        if (receivedRows[0]) {
          await client.query(`
            INSERT INTO chat_message_refs (id, chat_id, sender_id, room_type, created_at)
            VALUES ($1, $2, $3, 'private', $4)
            ON CONFLICT (id) DO NOTHING
          `, [receivedRows[0].id, receivedRows[0].chat_id, receivedRows[0].sender_id, Number(receivedRows[0].created_at) || Date.now()]);
        }
        await client.query(`
          UPDATE private_message_status
          SET status = CASE WHEN status = 'Seen' THEN status ELSE 'Delivered' END,
              status_at = CASE WHEN status = 'Seen' THEN status_at ELSE $4 END,
              updated_at = NOW()
          WHERE message_id = $1 AND sender_id = $2 AND recipient_id = $3
        `, [msg_id, toUser, socket.userId, at || Date.now()]);
        if (!rowCount) {
          await client.query('ROLLBACK');
          if (typeof ack === 'function') ack({ ok: true, duplicate: true });
          return;
        }
        await insertPendingChatEvents(client, [{
          recipientId: toUser,
          eventName: 'message:status',
          payload: { msg_id, status, at, actor_id: socket.userId },
        }]);
        await client.query('COMMIT');
        socket.emit('chat:activities:available');
        void deliverPendingChatEvents(socket.userId);
        void deliverPendingChatEvents(toUser);
        if (typeof ack === 'function') ack({ ok: true });
      } catch (err) {
        if (client) {
          try {
            await client.query('ROLLBACK');
          } catch (rollbackError) {
            console.error('Could not roll back delivered-status transaction:', rollbackError);
          }
        }
        console.error("❌ delivered error:", err);
        if (typeof ack === 'function') ack({ ok: false });
      } finally {
        client?.release();
      }
    });

    // READ
    socket.on("message:seen", async ({ msg_id, toUser, chat_id, at, status }, ack) => {
      try {
        const isUuid = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
        if (!socket.userId || !msg_id || !isUuid(toUser) || !isUuid(chat_id) || status !== 'Seen' || String(toUser) === String(socket.userId)) {
          if (typeof ack === 'function') ack({ ok: false, code: 400 });
          return;
        }
        if (await hasBlockedPair(socket.userId, toUser)) {
          if (typeof ack === 'function') ack({ ok: false, code: 'USER_BLOCKED' });
          return;
        }
        const { rows: memberships } = await pool.query(`
          SELECT COUNT(DISTINCT user_id)::INTEGER AS member_count
          FROM chat_members
          WHERE chat_id = $1 AND user_id = ANY($2::uuid[])
        `, [chat_id, [socket.userId, toUser]]);
        if (memberships[0]?.member_count !== 2) {
          if (typeof ack === 'function') ack({ ok: false, code: 403 });
          return;
        }
        const { rows: receiptPreference } = await pool.query(
          'SELECT read_receipts_enabled FROM users WHERE id = $1',
          [socket.userId],
        );
        if (receiptPreference[0]?.read_receipts_enabled === false) {
          if (typeof ack === 'function') ack({ ok: true, hidden: true });
          return;
        }
        const { rowCount: statusUpdated } = await pool.query(`
          INSERT INTO private_message_status (message_id, chat_id, sender_id, recipient_id, status, status_at)
          VALUES ($1, $2, $3, $4, 'Seen', $5)
          ON CONFLICT (message_id) DO UPDATE
          SET status = 'Seen', status_at = EXCLUDED.status_at, updated_at = NOW()
          WHERE private_message_status.chat_id = EXCLUDED.chat_id
            AND private_message_status.sender_id = EXCLUDED.sender_id
            AND private_message_status.recipient_id = EXCLUDED.recipient_id
        `, [msg_id, chat_id, toUser, socket.userId, at || Date.now()]);
        if (!statusUpdated) {
          const { rows: existingStatus } = await pool.query(
            'SELECT 1 FROM private_message_status WHERE message_id = $1',
            [msg_id],
          );
          if (existingStatus.length) {
            if (typeof ack === 'function') ack({ ok: false });
            return;
          }
        }
        await queueChatEvent(toUser, 'message:status', { msg_id, status, at, actor_id: socket.userId });
        if (typeof ack === 'function') ack({ ok: true });
      } catch (err) {
        console.error("Eror:", err);
        if (typeof ack === 'function') ack({ ok: false });
      }
    });

    socket.on('group:message:seen', async ({ msg_id, chat_id, at }, ack) => {
      try {
        const isUuid = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
        if (!socket.userId || !msg_id || !isUuid(chat_id)) {
          if (typeof ack === 'function') ack({ ok: false, code: 400 });
          return;
        }
        const { rows: refs } = await pool.query(`
          SELECT reference.sender_id
          FROM chat_message_refs reference
          JOIN chats chat ON chat.id = reference.chat_id AND chat.type = 'group'
          JOIN chat_members reader ON reader.chat_id = reference.chat_id AND reader.user_id = $2
          JOIN chat_members sender ON sender.chat_id = reference.chat_id AND sender.user_id = reference.sender_id
          WHERE reference.id = $1 AND reference.chat_id = $3 AND reference.sender_id <> $2
        `, [String(msg_id), socket.userId, chat_id]);
        if (!refs.length) {
          // The group message may have been removed from this device. Treat it as a
          // terminal no-op so it cannot block later command-phase recovery.
          if (typeof ack === 'function') ack({ ok: true });
          return;
        }
        const senderId = String(refs[0].sender_id);
        if (await hasBlockedPair(socket.userId, senderId)) {
          if (typeof ack === 'function') ack({ ok: false, code: 'USER_BLOCKED' });
          return;
        }
        const { rows: preference } = await pool.query(
          'SELECT read_receipts_enabled FROM users WHERE id = $1',
          [socket.userId],
        );
        if (preference[0]?.read_receipts_enabled === false) {
          if (typeof ack === 'function') ack({ ok: true, hidden: true });
          return;
        }
        const seenAt = Number.isFinite(Number(at)) ? Number(at) : Date.now();
        await pool.query(`
          INSERT INTO group_message_reads (message_id, chat_id, user_id, seen_at)
          VALUES ($1, $2, $3, $4)
          ON CONFLICT (message_id, user_id) DO UPDATE
          SET seen_at = LEAST(group_message_reads.seen_at, EXCLUDED.seen_at)
        `, [String(msg_id), chat_id, socket.userId, seenAt]);
        const { rows: counts } = await pool.query(
          'SELECT COUNT(*)::INTEGER AS read_count FROM group_message_reads WHERE message_id = $1',
          [String(msg_id)],
        );
        await queueChatEvent(senderId, 'group:message:read', {
          msg_id: String(msg_id),
          chat_id: String(chat_id),
          reader_id: String(socket.userId),
          seen_at: seenAt,
          read_count: Number(counts[0]?.read_count) || 0,
          actor_id: String(socket.userId),
        });
        if (typeof ack === 'function') ack({ ok: true });
      } catch (error) {
        console.error('Could not record group message read:', error);
        if (typeof ack === 'function') ack({ ok: false, code: 'persistence_failed' });
      }
    });

    // SEND APP COMMANDS
    socket.on("command:send", async (command, ack) => {
      try {
        if (!socket.userId
          || !command?.toUser
          || !command?.sender_id
          || String(command.sender_id) !== String(socket.userId)
          || !command?.type) {
          if (typeof ack === 'function') ack({ ok: false, code: 'invalid_command' });
          return;
        }
        if (await hasBlockedPair(socket.userId, command.toUser)) {
          if (typeof ack === 'function') ack({ ok: false, code: 'USER_BLOCKED' });
          return;
        }
        const allowedCommandTypes = new Set(['pin_message', 'unpin_message', 'chat_system_message', 'message_vanish']);
        if (!allowedCommandTypes.has(command.type)) {
          if (typeof ack === 'function') ack({ ok: false, code: 'unsupported_command' });
          return;
        }
        if (allowedCommandTypes.has(command.type)) {
          const systemMessage = command.type === 'chat_system_message' ? command.value?.message : null;
          let isCallRecord = false;
          const messageId = systemMessage?.id || command.value?.message_id;
          const chatId = systemMessage?.chat_id || command.value?.chat_id || command.chat_id;
          if (!chatId || (command.type !== 'message_vanish' && !messageId) || String(command.toUser) === String(socket.userId)) {
            if (typeof ack === 'function') ack({ ok: false, code: 'invalid_command' });
            return;
          }
          if (command.type === 'message_vanish'
            && (!Number.isFinite(Number(command.value?.duration)) || Number(command.value?.duration) < 0
              || !Number.isInteger(command.value?.ui_index) || command.value.ui_index < 0)) {
            if (typeof ack === 'function') ack({ ok: false, code: 'invalid_vanish_setting' });
            return;
          }
          if (command.type === 'chat_system_message') {
            let metadata;
            try {
              metadata = typeof systemMessage.content_url === 'string'
                ? JSON.parse(systemMessage.content_url)
                : systemMessage.content_url;
            } catch {
              if (typeof ack === 'function') ack({ ok: false, code: 'invalid_command' });
              return;
            }
            isCallRecord = metadata?.system_event === 'chat.call_recorded';
            if (systemMessage.sender_id !== 'system'
              || !['private', 'group', 'groupe'].includes(systemMessage.room_type)
              || String(metadata?.actorId) !== String(socket.userId)
              || !['chat.disappearing_changed', 'chat.message_pinned', 'chat.message_unpinned', 'chat.screenshot_taken', 'chat.call_recorded'].includes(metadata?.system_event)
              || (metadata?.system_event === 'chat.call_recorded' && (
                systemMessage.room_type !== 'private'
                || typeof metadata.callId !== 'string'
                || !metadata.callId
                || !['audio', 'video'].includes(metadata.callKind)
                || !['completed', 'missed', 'declined', 'cancelled', 'failed', 'busy'].includes(metadata.callStatus)
                || !Number.isFinite(metadata.durationMs)
                || metadata.durationMs < 0
              ))) {
              if (typeof ack === 'function') ack({ ok: false, code: 'invalid_command' });
              return;
            }
          }
          const { rows: members } = await pool.query(
            `SELECT cm.user_id FROM chat_members cm
             JOIN chats c ON c.id = cm.chat_id
             WHERE cm.chat_id = $1 AND cm.user_id = ANY($2::uuid[])
               AND ($3::boolean = false OR c.type = 'private')`,
            [chatId, [String(socket.userId), String(command.toUser)], isCallRecord],
          );
          const memberIds = new Set(members.map(({ user_id }) => String(user_id)));
          if (!memberIds.has(String(socket.userId)) || !memberIds.has(String(command.toUser))) {
            if (typeof ack === 'function') ack({ ok: false, code: 'not_chat_member' });
            return;
          }
          if (command.type === 'pin_message' || command.type === 'unpin_message') {
            const { rows: target } = await pool.query(
              'SELECT chat_id FROM chat_message_refs WHERE id = $1',
              [String(command.value?.message_id || '')],
            );
            if (target[0] && String(target[0].chat_id) !== String(chatId)) {
              if (typeof ack === 'function') ack({ ok: false, code: 'MESSAGE_CHAT_MISMATCH' });
              return;
            }
          }
        }
        const siblingDeviceIds = await getOtherDeviceIds(socket.userId, socket.deviceId);
        const events = [{ recipientId: command.toUser, eventName: 'command:receive', payload: command }];
        if (siblingDeviceIds.length) {
          events.push({
            recipientId: String(socket.userId),
            recipientDeviceIds: siblingDeviceIds,
            eventName: 'command:receive',
            payload: { ...command, self_device_sync: true },
          });
        }
        await queueChatEvents(events);
        if (typeof ack === 'function') ack({ ok: true });
      } catch (err) {
        console.error("Error:", err);
        if (typeof ack === 'function') ack({ ok: false });
      }
    });

    // SEND APP COMMANDS
    socket.on("messageCommands:send", async (record, ack) => {
      try {
        if (!socket.userId || !record?.toUser || !record?.sender_id || !record?.message_id
          || !record?.chat_id || !['edit', 'delete'].includes(record.command)
          || String(record.sender_id) !== String(socket.userId)) {
          if (typeof ack === 'function') ack({ ok: false, code: 'invalid_command' });
          return;
        }
        if (await hasBlockedPair(socket.userId, record.toUser)) {
          if (typeof ack === 'function') ack({ ok: false, code: 'USER_BLOCKED' });
          return;
        }
        if (record.chat_id) {
          const { rows: membership } = await pool.query(
            'SELECT user_id FROM chat_members WHERE chat_id = $1 AND user_id = ANY($2::uuid[])',
            [record.chat_id, [String(socket.userId), String(record.toUser)]],
          );
          const memberIds = new Set(membership.map(({ user_id }) => String(user_id)));
          if (!memberIds.has(String(socket.userId)) || !memberIds.has(String(record.toUser))) {
            if (typeof ack === 'function') ack({ ok: false, code: 'not_chat_member' });
            return;
          }
        }
        const { rows: targetReferences } = await pool.query(
          'SELECT chat_id, sender_id FROM chat_message_refs WHERE id = $1',
          [String(record.message_id)],
        );
        if (targetReferences[0]
          && (String(targetReferences[0].chat_id) !== String(record.chat_id)
            || String(targetReferences[0].sender_id) !== String(socket.userId))) {
          if (typeof ack === 'function') ack({ ok: false, code: 'MESSAGE_NOT_EDITABLE' });
          return;
        }
        const pendingMessage = await pool.query(
          'SELECT id, chat_id FROM pending_messages WHERE id = $1 AND sender_id = $2 AND toUser = $3 LIMIT 1',
          [record.message_id, record.sender_id, record.toUser],
        )
        if (pendingMessage.rows[0] && String(pendingMessage.rows[0].chat_id) !== String(record.chat_id)) {
          if (typeof ack === 'function') ack({ ok: false, code: 'MESSAGE_CHAT_MISMATCH' });
          return;
        }
        if (record.command === 'edit' && pendingMessage.rows.length) {
          await pool.query(
            'UPDATE pending_messages SET content = $1, edited = $2 WHERE id = $3 AND sender_id = $4 AND toUser = $5',
            [record.content, true, record.message_id, record.sender_id, record.toUser],
          )
        } else if (record.command === 'delete') {
          if (pendingMessage.rows.length) {
            await pool.query(
              'DELETE FROM pending_messages WHERE id = $1 AND sender_id = $2 AND toUser = $3',
              [record.message_id, record.sender_id, record.toUser],
            )
          }
          const remainingPending = await pool.query(
            'SELECT 1 FROM pending_messages WHERE id = $1 AND sender_id = $2 LIMIT 1',
            [record.message_id, record.sender_id],
          )
          if (!remainingPending.rows.length) {
            await removeUnreferencedMessageMedia(record.message_id, record.sender_id)
          }
        }
        const siblingDeviceIds = await getOtherDeviceIds(socket.userId, socket.deviceId);
        const events = [{ recipientId: record.toUser, eventName: 'messageCommands:receive', payload: record }];
        if (siblingDeviceIds.length) {
          events.push({
            recipientId: String(socket.userId),
            recipientDeviceIds: siblingDeviceIds,
            eventName: 'messageCommands:receive',
            payload: { ...record, self_device_sync: true },
          });
        }
        await queueChatEvents(events);
        if (typeof ack === 'function') ack({ ok: true });
      } catch (err) {
        console.error("Error:", err);
        if (typeof ack === 'function') ack({ ok: false });
      }
    });

    socket.on("message:reaction", async (reaction, ack) => {
      try {
        if (
          !socket.userId
          || !reaction?.chat_id
          || !reaction?.message_id
          || String(reaction.sender_id) !== String(socket.userId)
          || !['add', 'update', 'remove'].includes(reaction.action)
          || (reaction.action !== 'remove' && (typeof reaction.reaction !== 'string' || !reaction.reaction))
        ) return typeof ack === 'function' && ack({ ok: false, code: 400 });

        const { rows: members } = await pool.query(`
          SELECT cm.user_id
          FROM chat_members cm
          JOIN chats c ON c.id = cm.chat_id
          WHERE cm.chat_id = $1 AND c.type IN ('private', 'group')
        `, [reaction.chat_id]);
        if (!members.some(({ user_id }) => String(user_id) === String(socket.userId))) {
          return typeof ack === 'function' && ack({ ok: false, code: 403 });
        }
        const { rows: targetRefs } = await pool.query(
          'SELECT chat_id FROM chat_message_refs WHERE id = $1',
          [String(reaction.message_id)],
        );
        if (targetRefs[0] && String(targetRefs[0].chat_id) !== String(reaction.chat_id)) {
          return typeof ack === 'function' && ack({ ok: false, code: 403 });
        }

        const broadcast = {
          message_id: String(reaction.message_id),
          chat_id: String(reaction.chat_id),
          sender_id: String(socket.userId),
          sender_name: typeof reaction.sender_name === 'string' ? reaction.sender_name.slice(0, 128) : '',
          message_type: typeof reaction.message_type === 'string' ? reaction.message_type.slice(0, 32) : '',
          message_preview: typeof reaction.message_preview === 'string' ? reaction.message_preview.slice(0, 256) : '',
          action: reaction.action,
          reaction: reaction.action === 'remove' ? null : reaction.reaction,
        };

        const events = members
          .map(({ user_id }) => String(user_id))
          .filter((recipientId) => recipientId !== String(socket.userId))
          .map((recipientId) => ({
            recipientId,
            eventName: 'message:reaction',
            payload: { ...broadcast, toUser: recipientId },
          }));
        const siblingDeviceIds = await getOtherDeviceIds(socket.userId, socket.deviceId);
        if (siblingDeviceIds.length) {
          events.push({
            recipientId: String(socket.userId),
            recipientDeviceIds: siblingDeviceIds,
            eventName: 'message:reaction',
            payload: { ...broadcast, toUser: String(socket.userId), self_device_sync: true },
          });
        }
        await queueChatEvents(events);
        if (typeof ack === 'function') ack({ ok: true });
      } catch (err) {
        console.error("Message reaction delivery failed:", err);
        if (typeof ack === 'function') ack({ ok: false });
      }
    });

    socket.on("poll:vote", async (vote, ack) => {
      try {
        if (!socket.userId || !vote?.message_id || !vote?.chat_id || String(vote.user_id) !== String(socket.userId)) {
          return typeof ack === 'function' && ack({ ok: false, code: 400 });
        }
        if (!['vote', 'unvote'].includes(vote.action) || !Array.isArray(vote.option_indices) || vote.option_indices.length > 8) {
          return typeof ack === 'function' && ack({ ok: false, code: 400 });
        }
        const optionIndices = [...new Set(vote.option_indices)]
        if (optionIndices.some((index) => !Number.isInteger(index) || index < 0)) {
          return typeof ack === 'function' && ack({ ok: false, code: 400 });
        }
        if ((vote.action === 'unvote' && optionIndices.length) || (vote.action === 'vote' && !optionIndices.length)) {
          return typeof ack === 'function' && ack({ ok: false, code: 400 });
        }

        const { rows: memberships } = await pool.query(`
          SELECT c.type, c.destructed_at, cm.user_id
          FROM chats c
          JOIN chat_members cm ON cm.chat_id = c.id
          WHERE c.id = $1
        `, [vote.chat_id]);
        if (memberships[0]?.destructed_at) {
          return typeof ack === 'function' && ack({ ok: false, code: 'group_destructed' });
        }
        if (!memberships.some((member) => String(member.user_id) === String(socket.userId))) {
          return typeof ack === 'function' && ack({ ok: false, code: 403 });
        }

        const { rows: pollRows } = await pool.query(`
          SELECT poll.chat_id, poll.option_count, poll.allow_multiple_options,
            poll.anonymous_voting, poll.expires_at, poll.updated_at <= NOW() - INTERVAL '14 days' AS inactive, chat.type
          FROM chat_polls poll
          JOIN chats chat ON chat.id = poll.chat_id
          WHERE poll.message_id = $1
        `, [String(vote.message_id)]);
        const config = pollRows[0];
        if (!config) {
          return typeof ack === 'function' && ack({ ok: false, code: 410, ended: true });
        }
        if (String(config.chat_id) !== String(vote.chat_id)) {
          return typeof ack === 'function' && ack({ ok: false, code: 403 });
        }
        const pollExpired = config.expires_at !== null && Number(config.expires_at) <= Date.now();
        if (config.inactive || pollExpired) {
          return typeof ack === 'function' && ack({
            ok: false,
            code: 410,
            ended: true,
            end_reason: pollExpired ? 'expiry' : 'inactivity',
          });
        }
        if (optionIndices.some((index) => index >= Number(config.option_count))) {
          return typeof ack === 'function' && ack({ ok: false, code: 400 });
        }
        if (!config.allow_multiple_options && optionIndices.length > 1) {
          return typeof ack === 'function' && ack({ ok: false, code: 400 });
        }

        const isPrivate = config.type === 'private'
        const memberIds = [...new Set(memberships.map((member) => String(member.user_id)))]
        if (isPrivate && memberIds.length !== 2) {
          return typeof ack === 'function' && ack({ ok: false, code: 403 });
        }
        // Echo the committed aggregate to the voter as well so optimistic local
        // state is reconciled if another vote committed at the same time.
        const recipients = memberIds
        const anonymous = Boolean(config.anonymous_voting)
        const anonymousUserId = anonymous
          ? 'anon_' + createHmac('sha256', process.env.JWT_SECRET)
              .update(String(vote.message_id) + ':' + String(socket.userId))
              .digest('hex')
          : null;
        const voterKey = anonymous ? anonymousUserId : String(socket.userId);
        const client = await pool.connect();
        let updatedPoll;
        try {
          await client.query('BEGIN');
          const { rows: lockedPollRows } = await client.query(
            `SELECT expires_at, updated_at <= NOW() - INTERVAL '14 days' AS inactive
             FROM chat_polls WHERE message_id = $1 FOR UPDATE`,
            [String(vote.message_id)],
          );
          const lockedPoll = lockedPollRows[0];
          const lockedPollExpired = lockedPoll?.expires_at !== null
            && lockedPoll?.expires_at !== undefined
            && Number(lockedPoll.expires_at) <= Date.now();
          if (!lockedPoll || lockedPoll.inactive || lockedPollExpired) {
            await client.query('ROLLBACK');
            if (typeof ack === 'function') ack({
              ok: false,
              code: 410,
              ended: true,
              end_reason: lockedPollExpired ? 'expiry' : 'inactivity',
            });
            return;
          }
          if (vote.action === 'unvote') {
            await client.query(
              'DELETE FROM chat_poll_votes WHERE message_id = $1 AND voter_key = $2',
              [String(vote.message_id), voterKey],
            );
          } else {
            let voter = null;
            if (!anonymous) {
              const { rows: voters } = await client.query(
                'SELECT name, qiktag, avatar FROM users WHERE id = $1',
                [socket.userId],
              );
              voter = voters[0] || null;
            }
            await client.query(`
              INSERT INTO chat_poll_votes (message_id, voter_key, voter_id, option_indices, voter)
              VALUES ($1, $2, $3, $4::smallint[], $5::jsonb)
              ON CONFLICT (message_id, voter_key) DO UPDATE
              SET option_indices = EXCLUDED.option_indices,
                  voter = EXCLUDED.voter,
                  updated_at = NOW()
            `, [String(vote.message_id), voterKey, anonymous ? null : socket.userId, optionIndices, voter ? JSON.stringify(voter) : null]);
          }
          const { rows: pollActivityRows } = await client.query(
            'UPDATE chat_polls SET updated_at = NOW() WHERE message_id = $1 RETURNING (EXTRACT(EPOCH FROM updated_at) * 1000000)::BIGINT AS activity_at',
            [String(vote.message_id)],
          );
          const activityAt = Number(pollActivityRows[0]?.activity_at) || Date.now() * 1000;
          const { rows: storedVotes } = await client.query(
            'SELECT voter_key, option_indices, voter FROM chat_poll_votes WHERE message_id = $1 ORDER BY updated_at ASC',
            [String(vote.message_id)],
          );
          updatedPoll = {
            activity_at: activityAt,
            votes: Object.fromEntries(storedVotes.map((row) => [
              String(row.voter_key),
              config.allow_multiple_options ? row.option_indices.map(Number) : Number(row.option_indices[0]),
            ])),
            voters: Object.fromEntries(storedVotes
              .filter((row) => row.voter)
              .map((row) => [String(row.voter_key), row.voter])),
          };
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
        const events = recipients.map((recipientId) => {
          let recipientPoll = updatedPoll;
          if (anonymous) {
            const recipientAnonymousKey = 'anon_' + createHmac('sha256', process.env.JWT_SECRET)
              .update(String(vote.message_id) + ':' + recipientId)
              .digest('hex');
            if (Object.prototype.hasOwnProperty.call(updatedPoll.votes, recipientAnonymousKey)) {
              const recipientVotes = { ...updatedPoll.votes, [recipientId]: updatedPoll.votes[recipientAnonymousKey] };
              delete recipientVotes[recipientAnonymousKey];
              recipientPoll = { ...updatedPoll, votes: recipientVotes };
            }
          }
          const outgoing = {
            message_id: String(vote.message_id),
            chat_id: String(vote.chat_id),
            user_id: anonymous ? anonymousUserId : String(socket.userId),
            action: vote.action,
            option_indices: optionIndices,
            updated_poll: recipientPoll,
          };
          return {
            recipientId,
            eventName: 'poll:vote',
            payload: { ...outgoing, toUser: recipientId, actor_id: String(socket.userId) },
          };
        });
        await queueChatEvents(events);
        const selfEvent = events.find((event) => String(event.recipientId) === String(socket.userId));
        if (typeof ack === 'function') ack({ ok: true, ended: false, updated_poll: selfEvent?.payload?.updated_poll || updatedPoll })
      } catch (err) {
        console.error("Poll vote error:", err);
        if (typeof ack === 'function') ack({ ok: false });
      }
    });

    const callKey = (userId) => `active_call:${userId}`;
    const callAcceptedKey = (callId) => `active_call_accepted:${callId}`;
    const callAcceptedNoticeKey = (callId) => `active_call_accepted_notice:${callId}`;
    const callTerminalKey = (callId) => `active_call_terminal:${callId}`;
    const emitToUserDevices = async (userId, deviceIds, event, payload, excludedDeviceId) => {
      const allowedDevices = new Set((deviceIds || []).map(Number).filter(Number.isSafeInteger));
      if (!allowedDevices.size) return;
      const sockets = await io.in(String(userId)).fetchSockets();
      for (const target of sockets) {
        const deviceId = Number(target.data?.deviceId ?? target.deviceId ?? 1);
        if (allowedDevices.has(deviceId) && deviceId !== Number(excludedDeviceId)) target.emit(event, payload);
      }
    };
    const sendCallPush = async (recipientId, call, deviceIds) => {
      const registeredDeviceIds = [...new Set((deviceIds || []).map(Number).filter(Number.isSafeInteger))];
      if (!registeredDeviceIds.length) return;
      const { rows } = await pool.query(
        'SELECT token, platform, device_id, token_kind, call_enabled FROM push_tokens WHERE user_id = $1 AND device_id = ANY($2::int[])',
        [recipientId, registeredDeviceIds],
      );
      if (!rows.length) return;
      try {
        const result = await sendCallNotification(rows.map(({ token, platform, device_id, token_kind, call_enabled }) => ({
          token,
          platform,
          deviceId: Number(device_id),
          tokenKind: token_kind,
          callEnabled: call_enabled === true,
        })), call);
        if (result?.invalidTokens?.length) {
          await pool.query('DELETE FROM push_tokens WHERE token = ANY($1::text[])', [result.invalidTokens]);
        }
        if (result?.failedCount) console.error(`Call push failed for ${result.failedCount} device(s).`);
      } catch (error) { console.error('Call push failed:', error); }
    };
    const sendCallEndedPush = async (recipientId, call, deviceIds, reason = 'remoteEnded') => {
      const registeredDeviceIds = [...new Set((deviceIds || []).map(Number).filter(Number.isSafeInteger))];
      if (!registeredDeviceIds.length) return;
      const { rows } = await pool.query(
        'SELECT token, platform, token_kind, call_enabled FROM push_tokens WHERE user_id = $1 AND device_id = ANY($2::int[])',
        [recipientId, registeredDeviceIds],
      );
      if (!rows.length) return;
      try {
        const result = await sendNativeCallEndedNotification(rows.map(({ token, platform, token_kind, call_enabled }) => ({
          token,
          platform,
          tokenKind: token_kind,
          callEnabled: call_enabled === true,
        })), {
          callId: String(call.callId),
          eventId: uuidv5(`${call.callId}:ended`, CALL_EVENT_NAMESPACE),
          chatId: String(call.chatId || ''),
          fromUser: String(call.fromUser || ''),
          callerName: String(call.recipientName || 'Someone'),
          avatar: String(call.avatar || ''),
          kind: call.kind === 'video' ? 'video' : 'audio',
          startedAt: Number(call.startedAt) || Date.now(),
          reason,
        });
        if (result?.invalidTokens?.length) await pool.query('DELETE FROM push_tokens WHERE token = ANY($1::text[])', [result.invalidTokens]);
        if (result?.failedCount) console.error(`Call-ended push failed for ${result.failedCount} device(s).`);
      } catch (error) { console.error('Call-ended push failed:', error); }
    };
    const clearActiveCall = async (call) => {
      await redis.del(
        callKey(call.fromUser),
        callKey(call.toUser),
        callAcceptedKey(call.callId),
        callAcceptedNoticeKey(call.callId),
      );
    };

    globalThis.__qikchatDeclineIncomingCall = async ({ userId, deviceId, callId, actionToken } = {}) => {
      const actorId = String(userId || '')
      const normalizedCallId = String(callId || '')
      const normalizedDeviceId = Number(deviceId)
      if (!actorId || !normalizedCallId || !String(actionToken || '')) {
        return { ok: false, code: 'invalid_action' }
      }
      const rawCall = await redis.get(callKey(actorId))
      if (!rawCall) return { ok: true, alreadyEnded: true }
      let call
      try { call = JSON.parse(rawCall) } catch { return { ok: true, alreadyEnded: true } }
      if (String(call.callId) !== normalizedCallId || String(call.toUser) !== actorId) {
        return { ok: false, code: 'call_not_found' }
      }
      const expectedActionToken = Buffer.from(String(call.actionToken || ''))
      const suppliedActionToken = Buffer.from(String(actionToken))
      if (!expectedActionToken.length || expectedActionToken.length !== suppliedActionToken.length
        || !timingSafeEqual(expectedActionToken, suppliedActionToken)) {
        return { ok: false, code: 'invalid_action' }
      }
      if (Number.isSafeInteger(normalizedDeviceId) && normalizedDeviceId > 0
        && !(call.recipientDeviceIds || []).map(Number).includes(normalizedDeviceId)) {
        return { ok: false, code: 'device_not_allowed' }
      }
      const ended = Number(await redis.eval(`
        if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
        local result = redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[2], 'NX')
        if result then return 1 end
        return 0
      `, 2, callAcceptedKey(normalizedCallId), callTerminalKey(normalizedCallId), 'rejected', 90))
      if (!ended) return { ok: true, alreadyEnded: true }
      await emitToUserDevices(String(call.fromUser), [Number(call.initiatorDeviceId)], 'call:reject', {
        callId: normalizedCallId,
        chatId: String(call.chatId || ''),
        fromUser: actorId,
        toUser: String(call.fromUser),
      })
      await emitToUserDevices(actorId, call.recipientDeviceIds, 'call:cancelled', { callId: normalizedCallId }, normalizedDeviceId)
      await sendCallEndedPush(actorId, call, call.recipientDeviceIds.filter((id) => Number(id) !== normalizedDeviceId), 'declinedElsewhere')
      await clearActiveCall(call)
      return { ok: true }
    }

    const relayCallEvent = async (event, payload = {}, acknowledge) => {
      const respond = (result) => {
        if (typeof acknowledge === 'function') acknowledge(result)
      }
      if (!socket.userId || !payload.toUser || String(payload.toUser) === String(socket.userId)) {
        respond({ ok: false, code: 'invalid_call' })
        return
      }
      const callId = String(payload.callId || '');
      const chatId = String(payload.chatId || '');
      if (!callId || !chatId) {
        respond({ ok: false, code: 'invalid_call' })
        return
      }
      const recipient = String(payload.toUser);
      if (await hasBlockedPair(socket.userId, recipient)) {
        respond({ ok: false, code: 'unavailable' })
        return
      }
      if (payload.kind && !['audio', 'video'].includes(payload.kind)) {
        respond({ ok: false, code: 'invalid_call' })
        return
      }

      if (event === 'call:invite') {
        const { rows: sharedChat } = await pool.query(
          'SELECT 1 FROM chat_members caller ' +
            'JOIN chat_members recipient ON recipient.chat_id = caller.chat_id ' +
            'JOIN chats c ON c.id = caller.chat_id ' +
            "WHERE caller.chat_id = $1 AND caller.user_id = $2 " +
            "AND recipient.user_id = $3 AND c.type = 'private'",
          [chatId, socket.userId, recipient],
        );
        if (!sharedChat.length || !payload.offer?.sdp || payload.offer.type !== 'offer') {
          respond({ ok: false, code: 'invalid_call' })
          return
        }
        const [existing, ownCall] = await Promise.all([
          redis.get(callKey(recipient)),
          redis.get(callKey(String(socket.userId))),
        ]);
        if (existing || ownCall) {
          await emitToUserDevices(String(socket.userId), [socket.deviceId], 'call:busy', {
            callId, toUser: recipient, fromUser: recipient,
          });
          respond({ ok: false, code: 'busy' })
          return;
        }
        const deviceMap = await getDeviceIdsForUsers([String(socket.userId), recipient]);
        const recipientDeviceIds = deviceMap.get(recipient) || [];
        const inviterDeviceIds = deviceMap.get(String(socket.userId)) || [];
        if (!inviterDeviceIds.includes(Number(socket.deviceId))) inviterDeviceIds.push(Number(socket.deviceId));
        const { rows: callers } = await pool.query('SELECT name, avatar FROM users WHERE id = $1', [socket.userId]);
        const callRecord = {
          callId,
          eventId: uuidv5(callId, CALL_EVENT_NAMESPACE),
          actionToken: randomBytes(32).toString('base64url'),
          startedAt: Date.now(),
          chatId,
          fromUser: String(socket.userId),
          toUser: recipient,
          initiatorDeviceId: Number(socket.deviceId),
          inviterDeviceIds,
          recipientDeviceIds,
          acceptedRecipientDeviceId: null,
          kind: payload.kind === 'video' ? 'video' : 'audio',
          recipientName: callers[0]?.name || 'Someone',
          avatar: callers[0]?.avatar || '',
          offer: payload.offer,
        };
        await redis.del(callAcceptedKey(callId), callAcceptedNoticeKey(callId), callTerminalKey(callId));
        const reserved = Number(await redis.eval(`
          if redis.call('EXISTS', KEYS[1]) == 1 or redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
          redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
          redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[2])
          return 1
        `, 2, callKey(String(socket.userId)), callKey(recipient), JSON.stringify(callRecord), 90));
        if (!reserved) {
          await emitToUserDevices(String(socket.userId), [socket.deviceId], 'call:busy', {
            callId, toUser: recipient, fromUser: recipient,
          });
          respond({ ok: false, code: 'busy' })
          return;
        }
        await emitToUserDevices(recipient, recipientDeviceIds, 'call:invite', {
          ...callRecord, fromUser: String(socket.userId),
        });
        respond({ ok: true })
        await sendCallPush(recipient, callRecord, recipientDeviceIds);
        if (await isUserOnline(recipient)) {
          await emitToUserDevices(String(socket.userId), inviterDeviceIds, 'call:ringing', {
            callId, toUser: recipient,
          });
        }
        return;
      }

      if (!['call:accept', 'call:reject', 'call:end', 'call:offer', 'call:answer', 'call:ice-candidate', 'call:reaction', 'call:hold'].includes(event)) return;
      const activeCall = await redis.get(callKey(String(socket.userId)));
      if (!activeCall) {
        if (event === 'call:accept' || event === 'call:answer') {
          await emitToUserDevices(String(socket.userId), [Number(socket.deviceId)], 'call:cancelled', { callId });
        }
        respond({ ok: false, code: 'call_not_found' })
        return;
      }
      const call = JSON.parse(activeCall);
      if (call.callId !== callId || call.chatId !== chatId) {
        if (event === 'call:accept' || event === 'call:answer') {
          await emitToUserDevices(String(socket.userId), [Number(socket.deviceId)], 'call:cancelled', { callId });
        }
        respond({ ok: false, code: 'call_mismatch' })
        return;
      }
      if (await redis.exists(callTerminalKey(callId))) {
        if (event === 'call:accept' || event === 'call:answer') {
          await emitToUserDevices(String(socket.userId), [Number(socket.deviceId)], 'call:cancelled', { callId });
        }
        respond({ ok: false, code: 'call_ended' })
        return;
      }
      const callerSide = String(socket.userId) === String(call.fromUser);
      const recipientSide = String(socket.userId) === String(call.toUser);
      if (!callerSide && !recipientSide) {
        respond({ ok: false, code: 'invalid_call' })
        return
      }
      if (String(payload.toUser) !== String(callerSide ? call.toUser : call.fromUser)) {
        respond({ ok: false, code: 'invalid_call' })
        return
      }
      const deviceId = Number(socket.deviceId);
      if (callerSide && deviceId !== Number(call.initiatorDeviceId)) {
        respond({ ok: false, code: 'invalid_device' })
        return
      }
      if (recipientSide && !(call.recipientDeviceIds || []).map(Number).includes(deviceId)) {
        if (event === 'call:accept' || event === 'call:answer') {
          await emitToUserDevices(String(socket.userId), [deviceId], 'call:cancelled', { callId });
        }
        respond({ ok: false, code: 'invalid_device' })
        return;
      }

      let acceptedDeviceId = Number(await redis.get(callAcceptedKey(callId))) || null;
      if (event === 'call:accept' || event === 'call:answer') {
        if (!recipientSide) {
          respond({ ok: false, code: 'invalid_call' })
          return
        }
        if (!acceptedDeviceId) {
          const claimed = await redis.set(callAcceptedKey(callId), String(deviceId), 'EX', 6 * 60 * 60, 'NX');
          acceptedDeviceId = claimed === 'OK'
            ? deviceId
            : Number(await redis.get(callAcceptedKey(callId))) || null;
        }
        if (acceptedDeviceId !== deviceId) {
          await emitToUserDevices(String(socket.userId), [deviceId], 'call:accepted_elsewhere', { callId });
          respond({ ok: false, code: 'accepted_elsewhere' })
          return;
        }
        call.acceptedRecipientDeviceId = deviceId;
        call.acceptedAt = call.acceptedAt || Date.now();
        const callUpdated = Number(await redis.eval(`
          if redis.call('EXISTS', KEYS[3]) == 1 then return 0 end
          if redis.call('GET', KEYS[4]) ~= ARGV[2] then return 0 end
          for index = 1, 2 do
            local current = redis.call('GET', KEYS[index])
            if not current then return 0 end
            local record = cjson.decode(current)
            if record.callId ~= ARGV[1] then return 0 end
          end
          redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[4])
          redis.call('SET', KEYS[2], ARGV[3], 'EX', ARGV[4])
          return 1
        `, 4, callKey(String(call.fromUser)), callKey(String(call.toUser)), callTerminalKey(callId), callAcceptedKey(callId), callId, String(deviceId), JSON.stringify(call), 6 * 60 * 60));
        if (!callUpdated) {
          respond({ ok: false, code: 'call_ended' })
          return
        }
        if (event === 'call:accept') respond({ ok: true })
        const firstAcceptedEvent = await redis.set(callAcceptedNoticeKey(callId), '1', 'EX', 6 * 60 * 60, 'NX') === 'OK';
        if (firstAcceptedEvent) {
          await emitToUserDevices(String(call.toUser), call.recipientDeviceIds, 'call:accepted_elsewhere', { callId }, deviceId);
          await sendCallEndedPush(String(call.toUser), call, call.recipientDeviceIds.filter((id) => Number(id) !== deviceId), 'answeredElsewhere');
        }
      }

      if (event === 'call:reject') {
        if (!recipientSide || acceptedDeviceId) {
          if (acceptedDeviceId && acceptedDeviceId !== deviceId) {
            await emitToUserDevices(String(socket.userId), [deviceId], 'call:accepted_elsewhere', { callId });
          }
          return;
        }
        const ended = Number(await redis.eval(`
          if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
          local result = redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[2], 'NX')
          if result then return 1 end
          return 0
        `, 2, callAcceptedKey(callId), callTerminalKey(callId), 'rejected', 90));
        if (!ended) {
          const winner = Number(await redis.get(callAcceptedKey(callId))) || null;
          if (winner && winner !== deviceId) {
            await emitToUserDevices(String(socket.userId), [deviceId], 'call:accepted_elsewhere', { callId });
          }
          return;
        }
        await emitToUserDevices(String(call.fromUser), [call.initiatorDeviceId], 'call:reject', {
          ...payload, callId, chatId, fromUser: String(socket.userId),
        });
        await emitToUserDevices(String(call.toUser), call.recipientDeviceIds, 'call:cancelled', { callId }, deviceId);
        await sendCallEndedPush(String(call.toUser), call, call.recipientDeviceIds.filter((id) => Number(id) !== deviceId), 'declinedElsewhere');
        await clearActiveCall(call);
        return;
      }

      if (event === 'call:end') {
        if (acceptedDeviceId && recipientSide && acceptedDeviceId !== deviceId) return;
        const ended = await redis.set(callTerminalKey(callId), 'ended', 'EX', 90, 'NX');
        if (ended !== 'OK') return;
        const outgoing = { ...payload, callId, chatId, fromUser: String(socket.userId) };
        if (callerSide) {
          await emitToUserDevices(String(call.toUser), acceptedDeviceId ? [acceptedDeviceId] : call.recipientDeviceIds, 'call:end', outgoing);
          await sendCallEndedPush(String(call.toUser), call, acceptedDeviceId ? [acceptedDeviceId] : call.recipientDeviceIds, 'remoteEnded');
        } else {
          await emitToUserDevices(String(call.fromUser), [call.initiatorDeviceId], 'call:end', outgoing);
          await emitToUserDevices(String(call.toUser), call.recipientDeviceIds, 'call:cancelled', { callId }, deviceId);
        }
        await clearActiveCall(call);
        return;
      }

      if (!acceptedDeviceId || (recipientSide && acceptedDeviceId !== deviceId)) return;
      const targetUserId = callerSide ? String(call.toUser) : String(call.fromUser);
      const targetDeviceIds = callerSide ? [acceptedDeviceId] : [Number(call.initiatorDeviceId)];
      await emitToUserDevices(targetUserId, targetDeviceIds, event, {
        ...payload, callId, chatId, fromUser: String(socket.userId),
      });
    };

    socket.on('call:invite', (payload, acknowledge) => void relayCallEvent('call:invite', payload, acknowledge));
    socket.on('call:accept', (payload, acknowledge) => void relayCallEvent('call:accept', payload, acknowledge));
    socket.on('call:reject', (payload) => void relayCallEvent('call:reject', payload));
    socket.on('call:end', (payload) => void relayCallEvent('call:end', payload));
    socket.on('call:offer', (payload) => void relayCallEvent('call:offer', payload));
    socket.on('call:answer', (payload) => void relayCallEvent('call:answer', payload));
    socket.on('call:ice-candidate', (payload) => void relayCallEvent('call:ice-candidate', payload));
    socket.on('call:reaction', (payload) => void relayCallEvent('call:reaction', payload));
    socket.on('call:hold', (payload) => void relayCallEvent('call:hold', payload));
    // DISCONNECT
    socket.on("disconnect", async () => {
      if (!socket.userId) return;
      try {
        if (socket.presenceLeaseTimer) clearInterval(socket.presenceLeaseTimer);
        if (socket.presenceTracked) {
          const becameOffline = await removePresenceSocket(String(socket.userId), socket.id);
          socket.presenceTracked = false;
          if (becameOffline) {
            await notifyChatMembers(socket.userId, 'presence:offline');
          }
        }

        const activeCall = await redis.get(callKey(String(socket.userId)));
        if (activeCall) {
          const call = JSON.parse(activeCall);
          const liveSockets = await io.in(String(socket.userId)).fetchSockets();
          const deviceId = Number(socket.deviceId);
          const sameDeviceStillConnected = liveSockets.some((candidate) =>
            candidate.id !== socket.id
            && Number(candidate.data?.deviceId ?? candidate.deviceId ?? 1) === deviceId,
          );
          const callerDeviceEnded = String(call.fromUser) === String(socket.userId)
            && Number(call.initiatorDeviceId) === deviceId
            && !sameDeviceStillConnected;
          const acceptedDeviceId = Number(await redis.get(callAcceptedKey(call.callId)))
            || Number(call.acceptedRecipientDeviceId)
            || null;
          const acceptedRecipientDeviceEnded = String(call.toUser) === String(socket.userId)
            && acceptedDeviceId === deviceId
            && !sameDeviceStillConnected;
          if (callerDeviceEnded || acceptedRecipientDeviceEnded) {
            const ended = await redis.set(callTerminalKey(call.callId), 'disconnect', 'EX', 90, 'NX');
            if (ended === 'OK') {
              const otherUserId = callerDeviceEnded ? String(call.toUser) : String(call.fromUser);
              const otherDeviceIds = callerDeviceEnded
                ? (acceptedDeviceId ? [acceptedDeviceId] : call.recipientDeviceIds)
                : [Number(call.initiatorDeviceId)];
              if (!(await hasBlockedPair(socket.userId, otherUserId))) {
                await emitToUserDevices(otherUserId, otherDeviceIds, 'call:end', {
                  callId: call.callId,
                  chatId: call.chatId,
                  fromUser: String(socket.userId),
                  reason: 'disconnect',
                });
              }
              await clearActiveCall(call);
            }
          }
        }
      } catch (err) {
        console.error("❌ disconnect cleanup error:", err);
      }
    });
  });
  return adapterReady;
}
