export const CHAT_EVENT_COMMANDS = new Set([
  'command:receive',
  'messageCommands:receive',
  'message:reaction',
  'poll:vote',
  'poll:ended',
  'message:status',
  'group:message:read',
]);

// These events invalidate local group membership state. They must reach the
// affected device even when the actor and recipient have blocked each other,
// otherwise the stale event can prevent later per-device activity delivery.
export const CHAT_STATE_EVENTS = new Set([
  'group:created',
  'group:member:removed',
  'group:destructed',
]);

export const isChatStateEvent = (eventName) => CHAT_STATE_EVENTS.has(eventName);

export const getChatEventPhase = (eventName) =>
  CHAT_EVENT_COMMANDS.has(eventName)
  || eventName?.startsWith('command:')
  || eventName?.startsWith('messageCommands:')
    ? 1
    : 0;

export const getActivityParentMessageId = (payload = {}) => {
  const candidates = [
    payload.message_id,
    payload.msg_id,
    payload.message?.id,
    payload.value?.message_id,
    payload.value?.message?.id,
  ];
  const parentMessageId = candidates.find((value) => typeof value === 'string' && value.length > 0);
  return parentMessageId || null;
};

/**
 * Insert activity rows using one per-recipient counter lock. Call this inside an
 * existing transaction so an allocated sequence is committed with its event.
 */
export const insertPendingChatEvents = async (client, events = []) => {
  if (!events.length) return [];

  const eventsByRecipient = new Map();
  for (const event of events) {
    const recipientId = String(event.recipientId);
    const bucket = eventsByRecipient.get(recipientId) || [];
    bucket.push(event);
    eventsByRecipient.set(recipientId, bucket);
  }

  const insertedEvents = [];
  const recipientIds = [...eventsByRecipient.keys()].sort();
  for (const recipientId of recipientIds) {
    const { rows: registeredDevices } = await client.query(
      'SELECT device_id FROM chat_devices WHERE user_id = $1 ORDER BY device_id',
      [recipientId],
    );
    if (!registeredDevices.length) continue;
    const recipientEvents = eventsByRecipient.get(recipientId);
    const deviceIds = registeredDevices.map(({ device_id }) => Number(device_id));
    for (const deviceId of deviceIds) {
      const deviceEvents = recipientEvents.filter((event) =>
        !Array.isArray(event.recipientDeviceIds) || event.recipientDeviceIds.includes(deviceId),
      );
      if (!deviceEvents.length) continue;
      await client.query(
        'INSERT INTO chat_event_counters (recipient_id, device_id, last_sequence) VALUES ($1, $2, 0) ON CONFLICT (recipient_id, device_id) DO NOTHING',
        [recipientId, deviceId],
      );
      const { rows: counterRows } = await client.query(
        'UPDATE chat_event_counters SET last_sequence = last_sequence + $3 WHERE recipient_id = $1 AND device_id = $2 RETURNING last_sequence',
        [recipientId, deviceId, deviceEvents.length],
      );
      const finalSequence = Number(counterRows[0]?.last_sequence);
      if (!Number.isSafeInteger(finalSequence)) throw new Error('Could not allocate chat activity sequence.');
      const firstSequence = finalSequence - deviceEvents.length + 1;

      for (let offset = 0; offset < deviceEvents.length; offset += 200) {
        const batch = deviceEvents.slice(offset, offset + 200);
        const params = [];
        const valueSql = batch.map((event, batchIndex) => {
          const eventIndex = offset + batchIndex;
          const firstParam = params.length + 1;
          params.push(
            recipientId,
            deviceId,
            event.eventName,
            JSON.stringify(event.payload || {}),
            event.dedupeKey || null,
            getChatEventPhase(event.eventName),
            firstSequence + eventIndex,
          );
          return `($${firstParam}, $${firstParam + 1}, $${firstParam + 2}, $${firstParam + 3}::jsonb, $${firstParam + 4}, $${firstParam + 5}, $${firstParam + 6})`;
        });
        const { rows } = await client.query(
          'INSERT INTO pending_chat_events (recipient_id, recipient_device_id, event_name, payload, dedupe_key, event_phase, event_sequence) VALUES ' +
            valueSql.join(', ') +
            ' ON CONFLICT (recipient_id, recipient_device_id, event_name, dedupe_key) WHERE dedupe_key IS NOT NULL ' +
            'DO UPDATE SET payload = EXCLUDED.payload, event_phase = EXCLUDED.event_phase ' +
            'RETURNING id, recipient_id, recipient_device_id, event_name, payload, event_phase, event_sequence',
          params,
        );
        insertedEvents.push(...rows);
      }
    }
  }

  return insertedEvents.sort((a, b) =>
    String(a.recipient_id).localeCompare(String(b.recipient_id))
    || Number(a.recipient_device_id) - Number(b.recipient_device_id)
    || Number(a.event_phase) - Number(b.event_phase)
    || Number(a.event_sequence) - Number(b.event_sequence),
  );
};
