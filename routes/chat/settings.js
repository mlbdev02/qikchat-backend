import Router from 'express';
import { randomUUID } from 'node:crypto';
import shortid from 'shortid';
import { pool } from '../../db/db.js';
import { createGroupChat } from '../../controllers/create_chat.js';
import VerifToken from '../../security/VerifJwt.js';
import { sendAccountReportToDeveloper } from '../../services/bubbleReports.js';
import { insertPendingChatEvents } from '../../services/chatEvents.js';
import { buildPublicMediaUrl, getUploadedMediaIdentifier } from '../../services/mediaStorage.js';

const router = Router();
const getAuthenticatedUserId = (user) => typeof user === 'string' ? user : user?.id || user?.user_id || user?.sub;
const isUuid = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const accountReportReasons = new Set([
  'Spam or misleading',
  'Harassment or bullying',
  'Hate or abusive content',
  'Nudity or sexual content',
  'Violence or dangerous activity',
]);
const uploadedMediaUrl = (value, requestOrigin) => {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const filename = getUploadedMediaIdentifier(value);
  if (!filename) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    return { url: buildPublicMediaUrl(filename, requestOrigin), filename };
  } catch {
    return null;
  }
};
const mediaUrlFromValue = (value) => {
  if (typeof value !== 'string' || value.length > 4096) return null;
  try {
    const parsed = JSON.parse(value);
    return typeof parsed?.uri === 'string' ? parsed.uri : typeof parsed?.url === 'string' ? parsed.url : null;
  } catch {
    return value;
  }
};

const requireGroupAdmin = async (chatId, userId) => {
  const { rows } = await pool.query(`SELECT c.type, c.destructed_at, cm.role FROM chats c JOIN chat_members cm ON cm.chat_id = c.id WHERE c.id = $1 AND cm.user_id = $2`, [chatId, userId]);
  return rows[0] && rows[0].type === 'group' && !rows[0].destructed_at && ['owner', 'admin'].includes(rows[0].role);
};

const getGroupMemberIds = async (chatId, client = pool) => {
  const { rows } = await client.query(`SELECT user_id FROM chat_members WHERE chat_id = $1`, [chatId]);
  return rows.map((row) => row.user_id);
};

const enqueueGroupLifecycleEvent = async (client, userIds, eventName, payload) => {
  const recipients = [...new Set((Array.isArray(userIds) ? userIds : [userIds]).map(String))];
  return insertPendingChatEvents(client, recipients.map((recipientId) => ({ recipientId, eventName, payload })));
};

const deliverGroupLifecycleEvents = (userIds) => {
  const deliverPendingEvents = globalThis.__qikchatDeliverPendingEvents;
  if (typeof deliverPendingEvents !== 'function') return;
  for (const userId of new Set((Array.isArray(userIds) ? userIds : [userIds]).map(String))) {
    void deliverPendingEvents(userId);
  }
};

const hasBlockedPair = async (userId, otherUserId) => {
  const { rows } = await pool.query(`
    SELECT 1 FROM blocked_users
    WHERE (user_id = $1 AND blocked_user_id = $2)
       OR (user_id = $2 AND blocked_user_id = $1)
    LIMIT 1
  `, [userId, otherUserId]);
  return Boolean(rows[0]);
};

router.get('/api/chat/block/status', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const otherUserId = typeof req.query.userId === 'string' ? req.query.userId : '';
    const isUuid = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
    if (!isUuid(userId) || !isUuid(otherUserId) || userId === otherUserId) {
      return res.status(400).json({ ok: false, msg: 'Invalid user ID.' });
    }
    const { rows } = await pool.query(`
      SELECT
        EXISTS (SELECT 1 FROM blocked_users WHERE user_id = $1 AND blocked_user_id = $2) AS blocked_by_me,
        EXISTS (SELECT 1 FROM blocked_users WHERE user_id = $2 AND blocked_user_id = $1) AS blocked_me
    `, [userId, otherUserId]);
    return res.json({
      ok: true,
      blockedByMe: Boolean(rows[0]?.blocked_by_me),
      blockedMe: Boolean(rows[0]?.blocked_me),
    });
  } catch (error) {
    console.error('[chat block status error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not load this chat status.' });
  }
});

router.post('/api/chat/group/join-code/usability', VerifToken, async (req, res) => {
  let client;
  let transactionOpen = false;
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId, maxUses } = req.body || {};
    if (maxUses !== null && maxUses !== 1) {
      return res.status(400).json({ ok: false, msg: 'Join codes can be configured for one use or unlimited uses.' });
    }
    if (!(await requireGroupAdmin(chatId, userId))) {
      return res.status(403).json({ ok: false, msg: 'Only group admins can change join code usability.' });
    }

    client = await pool.connect();
    await client.query('BEGIN');
    transactionOpen = true;
    const { rows } = await client.query(`
      INSERT INTO group_permissions(chat_id, add_members_policy, share_group_policy, join_code_max_uses, updated_at)
      VALUES($1, 'admins', 'admins', $2, NOW())
      ON CONFLICT(chat_id) DO UPDATE SET
        join_code_max_uses = EXCLUDED.join_code_max_uses
      RETURNING add_members_policy, share_group_policy, join_code_max_uses,
        (EXTRACT(EPOCH FROM updated_at) * 1000)::bigint AS updated_at
    `, [chatId, maxUses]);
    await client.query(
      'UPDATE group_invite_links SET max_uses = $2 WHERE chat_id = $1 AND join_code IS NOT NULL',
      [chatId, maxUses],
    );
    await client.query('COMMIT');
    transactionOpen = false;

    const permissions = rows[0];
    const memberIds = await getGroupMemberIds(chatId);
    for (const memberId of memberIds) {
      await emitGroupActivity([memberId], 'group:permissions:updated', {
        chatId: String(chatId), permissions,
      }, userId);
    }
    return res.json({ ok: true, permissions });
  } catch (error) {
    if (transactionOpen && client) await client.query('ROLLBACK').catch(() => undefined);
    console.error('[group join code usability update error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not update join code usability.' });
  } finally {
    client?.release();
  }
});

const emitGroupActivity = async (memberIds, eventName, payload, actorId) => {
  if (!globalThis.__qikchatIO) return;
  const targetId = payload.target_id || payload.targetId || payload.memberId;
  await Promise.all(memberIds.map(async (memberId) => {
    for (const relatedUserId of [actorId, targetId]) {
      if (relatedUserId && String(relatedUserId) !== String(memberId)
        && await hasBlockedPair(relatedUserId, memberId)) return;
    }
    globalThis.__qikchatIO.to(String(memberId)).emit(eventName, {
      ...payload,
      actor_id: actorId ? String(actorId) : undefined,
      target_id: targetId ? String(targetId) : undefined,
    });
  }));
};

const rotateGroupEpoch = async (chatId, userId, client = pool) => {
  const { rows } = await client.query(`
    INSERT INTO group_key_epochs(chat_id, epoch, rotated_by) VALUES($1, 1, $2)
    ON CONFLICT(chat_id) DO UPDATE SET epoch = group_key_epochs.epoch + 1, rotated_at = NOW(), rotated_by = EXCLUDED.rotated_by
    RETURNING epoch
  `, [chatId, userId]);
  return Number(rows[0]?.epoch || 1);
};

const getGroupInfo = async (chatId) => {
  const { rows } = await pool.query('SELECT id, name, avatar FROM chats WHERE id = $1 AND type = \'group\'', [chatId]);
  return rows[0] || null;
};

const getUserLabel = async (userId) => {
  if (!userId) return 'A member';
  const { rows } = await pool.query(
    `SELECT COALESCE(NULLIF(name, ''), NULLIF(qiktag, ''), 'A member') AS label FROM users WHERE id = $1`,
    [userId],
  );
  return rows[0]?.label || 'A member';
};

const publishGroupSystemMessage = async (chatId, content, systemEvent, excludeUserId = null) => {
  const queueEvents = globalThis.__qikchatQueueEvents;
  if (typeof queueEvents !== 'function') throw new Error('Durable group event delivery is unavailable.');
  const group = await getGroupInfo(chatId);
  const { rows } = await pool.query('SELECT user_id FROM chat_members WHERE chat_id = $1', [chatId]);
  const message = {
    id: randomUUID(),
    chat_id: String(chatId),
    sender_id: 'system',
    content,
    type: 'system',
    content_url: JSON.stringify(systemEvent),
    room_type: 'group',
    group_name: group?.name || 'Group',
    group_avatar: group?.avatar || null,
    created_at: Date.now(),
    actor_id: systemEvent.actor_id || systemEvent.actorId || systemEvent.requestedBy || null,
    target_id: systemEvent.target_id || systemEvent.targetId || null,
  };
  const events = rows
    .filter(({ user_id }) => excludeUserId === null || String(user_id) !== String(excludeUserId))
    .map(({ user_id }) => ({ recipientId: String(user_id), eventName: 'group:system-message', payload: message }));
  await queueEvents(events);
};

const emitGroupSettingsUpdate = async (chatId, update, actorId) => {
  if (update.type === 'name') {
    const actor = await getUserLabel(actorId);
    await publishGroupSystemMessage(chatId, `${actor} changed the group name to "${update.name}".`, {
      system_event: 'group.name_changed',
      actorId: String(actorId),
      actorName: actor,
      name: update.name,
    });
  } else if (update.type === 'icon') {
    const actor = await getUserLabel(actorId);
    await publishGroupSystemMessage(chatId, `${actor} updated the group icon.`, {
      system_event: 'group.icon_updated',
      actorId: String(actorId),
      actorName: actor,
      avatar: update.avatar || null,
    });
  } else if (update.type === 'disappearing') {
    const actor = await getUserLabel(actorId);
    const label = {
      0: 'Off',
      25200000: '7 hours',
      50400000: '14 hours',
      86400000: '24 hours',
      259200000: '3 days',
      1209600000: '14 days',
      2592000000: '30 days',
      7776000000: '90 days',
    }[Number(update.duration)] || 'a new duration';
    await publishGroupSystemMessage(chatId, `${actor} set disappearing messages to ${label}.`, {
      system_event: 'group.disappearing_changed',
      actorId: String(actorId),
      actorName: actor,
      duration: Number(update.duration),
    });
  }
  const memberIds = await getGroupMemberIds(chatId);
  for (const memberId of memberIds) {
    await emitGroupActivity([memberId], 'group:settings:updated', {
      chatId: String(chatId),
      ...update,
      updatedBy: String(actorId),
    }, actorId);
  }
};

router.get('/api/chat/group/list', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { rows } = await pool.query(`
      SELECT c.id, c.name, c.avatar, c.created_at, c.destructed_at, c.disappearing_enabled,
        (EXTRACT(EPOCH FROM c.disappearing_duration) * 1000)::bigint AS disappearing_millisecs,
        COALESCE(gp.add_members_policy, 'admins') AS add_members_policy,
        COALESCE(gp.share_group_policy, 'admins') AS share_group_policy,
        COALESCE((EXTRACT(EPOCH FROM gp.updated_at) * 1000)::bigint, 0) AS permissions_updated_at,
        COALESCE(
          json_agg(json_build_object(
            'user_id', cm.user_id,
            'role', cm.role,
            'joined_at', cm.joined_at,
            'name', u.name,
            'qiktag', u.qiktag,
            'avatar', u.avatar
          ) ORDER BY CASE WHEN cm.role = 'owner' THEN 0 WHEN cm.role = 'admin' THEN 1 ELSE 2 END, u.name)
          FILTER (WHERE cm.user_id IS NOT NULL),
          '[]'::json
        ) AS members
      FROM chats c
      JOIN chat_members mine ON mine.chat_id = c.id
        AND (mine.user_id = $1 OR NOT EXISTS (SELECT 1 FROM chat_members active_member WHERE active_member.chat_id = c.id))
      LEFT JOIN chat_members cm ON cm.chat_id = c.id
      LEFT JOIN users u ON u.id = cm.user_id
      LEFT JOIN group_permissions gp ON gp.chat_id = c.id
      WHERE c.type = 'group'
        AND (c.destructed_at IS NULL OR mine.user_id = $1)
      GROUP BY c.id, gp.add_members_policy, gp.share_group_policy, gp.updated_at
      ORDER BY c.created_at DESC
    `, [userId]);
    return res.json({ ok: true, groups: rows });
  } catch (error) {
    console.error('[group list sync error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not sync your groups.' });
  }
});

router.post('/api/chat/group/destruct', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId } = req.body || {};
    if (!chatId) return res.status(400).json({ ok: false, msg: 'Missing group ID.' });
    const client = await pool.connect();
    let memberIds = [];
    let destructedAt = 0;
    try {
      await client.query('BEGIN');
      const { rows: access } = await client.query(`
        SELECT c.destructed_at, cm.role
        FROM chats c
        JOIN chat_members cm ON cm.chat_id = c.id AND cm.user_id = $2
        WHERE c.id = $1 AND c.type = 'group'
        FOR UPDATE OF c, cm
      `, [chatId, userId]);
      if (!access.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, msg: 'Group not found.' });
      }
      if (!['owner', 'admin'].includes(access[0].role)) {
        await client.query('ROLLBACK');
        return res.status(403).json({ ok: false, msg: 'Only group admins can destruct this group.' });
      }
      const { rows: updated } = await client.query(`
        UPDATE chats SET destructed_at = COALESCE(destructed_at, NOW())
        WHERE id = $1 AND type = 'group'
        RETURNING destructed_at
      `, [chatId]);
      if (!updated.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ ok: false, msg: 'This group could not be destructed.' });
      }
      destructedAt = new Date(updated[0].destructed_at).getTime();
      memberIds = await getGroupMemberIds(chatId, client);
      await enqueueGroupLifecycleEvent(client, memberIds, 'group:destructed', {
        chatId: String(chatId), destructedAt, actor_id: String(userId),
      });
      // Preserve the locally cached group through its per-device event, then
      // remove all server-side group metadata and history in the same commit.
      await client.query("DELETE FROM chats WHERE id = $1 AND type = 'group'", [chatId]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    deliverGroupLifecycleEvents(memberIds);
    return res.json({ ok: true, destructedAt });
  } catch (error) {
    console.error('[group destruct error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not destruct this group.' });
  }
});

router.get('/api/chat/group/members', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId } = req.query;
    const { rows: access } = await pool.query(`SELECT 1 FROM chat_members cm JOIN chats c ON c.id = cm.chat_id WHERE cm.chat_id = $1 AND cm.user_id = $2 AND c.type = 'group'`, [chatId, userId]);
    if (!access.length) return res.status(403).json({ ok: false, msg: 'You are not a member of this group.' });
    const { rows } = await pool.query(`
      SELECT u.id AS user_id, u.name, u.qiktag, u.avatar, cm.role, cm.joined_at
      FROM chat_members cm JOIN users u ON u.id = cm.user_id
      WHERE cm.chat_id = $1
      ORDER BY CASE WHEN cm.role = 'owner' THEN 0 WHEN cm.role = 'admin' THEN 1 ELSE 2 END, u.name ASC
    `, [chatId]);
    return res.json({ ok: true, members: rows });
  } catch (error) {
    console.error('[group members error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not load group members.' });
  }
});

router.post('/api/chat/group/member-role', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId, memberId, role } = req.body || {};
    if (!['admin', 'member'].includes(role) || !(await requireGroupAdmin(chatId, userId))) return res.status(403).json({ ok: false, msg: 'Only group admins can change roles.' });
    const { rowCount } = await pool.query(`UPDATE chat_members SET role = $1 WHERE chat_id = $2 AND user_id = $3 AND role <> 'owner'`, [role, chatId, memberId]);
    if (!rowCount) return res.status(404).json({ ok: false, msg: 'Member not found.' });
    if (globalThis.__qikchatIO) {
      const memberIds = await getGroupMemberIds(chatId);
      await emitGroupActivity(memberIds, 'group:member:role', {
        chatId: String(chatId), memberId: String(memberId), role,
      }, userId);
    }
    const actor = await getUserLabel(userId);
    const target = await getUserLabel(memberId);
    await publishGroupSystemMessage(chatId, role === 'admin'
      ? `${actor} made ${target} a group admin.`
      : `${actor} removed ${target}'s admin role.`, {
      system_event: role === 'admin' ? 'group.admin_granted' : 'group.admin_removed',
      actorId: String(userId),
      actorName: actor,
      targetId: String(memberId),
      targetName: target,
    });
    return res.json({ ok: true });
  } catch (error) {
    console.error('[group role error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not update member role.' });
  }
});

router.post('/api/chat/group/transfer-owner', VerifToken, async (req, res) => {
  const userId = String(getAuthenticatedUserId(req.user) || '');
  const chatId = String(req.body?.chatId || '');
  const memberId = String(req.body?.memberId || '');
  if (!chatId || !memberId || memberId === userId) {
    return res.status(400).json({ ok: false, msg: 'Choose another group member to become the owner.' });
  }

  const client = await pool.connect();
  let committed = false;
  try {
    await client.query('BEGIN');
    const { rows: ownerRows } = await client.query(`
      SELECT cm.role
      FROM chats c
      JOIN chat_members cm ON cm.chat_id = c.id AND cm.user_id = $2
      WHERE c.id = $1 AND c.type = 'group' AND c.destructed_at IS NULL
      FOR UPDATE OF c, cm
    `, [chatId, userId]);
    if (ownerRows[0]?.role !== 'owner') {
      await client.query('ROLLBACK');
      return res.status(403).json({ ok: false, msg: 'Only the current group owner can transfer ownership.' });
    }

    const { rows: targetRows } = await client.query(`
      SELECT role FROM chat_members
      WHERE chat_id = $1 AND user_id = $2
      FOR UPDATE
    `, [chatId, memberId]);
    if (!targetRows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, msg: 'That person is not a member of this group.' });
    }
    if (targetRows[0].role === 'owner') {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, msg: 'This member already owns the group.' });
    }

    const { rowCount: previousOwnerUpdated } = await client.query(
      "UPDATE chat_members SET role = 'admin' WHERE chat_id = $1 AND user_id = $2 AND role = 'owner'",
      [chatId, userId],
    );
    if (!previousOwnerUpdated) {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, msg: 'Group ownership changed. Refresh and try again.' });
    }

    const { rowCount: newOwnerUpdated } = await client.query(
      "UPDATE chat_members SET role = 'owner' WHERE chat_id = $1 AND user_id = $2 AND role <> 'owner'",
      [chatId, memberId],
    );
    if (!newOwnerUpdated) {
      await client.query('ROLLBACK');
      return res.status(409).json({ ok: false, msg: 'That member could not be made the owner.' });
    }
    await client.query('COMMIT');
    committed = true;

    try {
      const memberIds = await getGroupMemberIds(chatId);
      await emitGroupActivity(memberIds, 'group:member:role', {
        chatId,
        memberId: userId,
        role: 'admin',
      }, userId);
      await emitGroupActivity(memberIds, 'group:member:role', {
        chatId,
        memberId,
        role: 'owner',
      }, userId);
      const actor = await getUserLabel(userId);
      const target = await getUserLabel(memberId);
      await publishGroupSystemMessage(chatId, `${actor} transferred group ownership to ${target}.`, {
        system_event: 'group.owner_transferred',
        actorId: userId,
        actorName: actor,
        targetId: memberId,
        targetName: target,
      });
    } catch (eventError) {
      console.error('[group owner transfer event delivery error]', eventError);
    }
    return res.json({ ok: true });
  } catch (error) {
    if (!committed) await client.query('ROLLBACK').catch(() => undefined);
    console.error('[group owner transfer error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not transfer group ownership.' });
  } finally {
    client.release();
  }
});

router.get('/api/chat/group/permissions', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId } = req.query;
    const { rows: member } = await pool.query(`
      SELECT cm.role, cm.joined_at FROM chat_members cm JOIN chats c ON c.id = cm.chat_id
      WHERE cm.chat_id = $1 AND cm.user_id = $2 AND c.type = 'group'
    `, [chatId, userId]);
    if (!member.length) return res.status(403).json({ ok: false, msg: 'You are not a member of this group.' });
    const { rows } = await pool.query(`
      SELECT add_members_policy, share_group_policy, join_code_max_uses,
        (EXTRACT(EPOCH FROM updated_at) * 1000)::bigint AS updated_at
      FROM group_permissions WHERE chat_id = $1
    `, [chatId]);
    const permissions = rows[0] || { add_members_policy: 'admins', share_group_policy: 'admins', join_code_max_uses: null, updated_at: 0 };
    return res.json({ ok: true, permissions, member: member[0] });
  } catch (error) {
    console.error('[group permissions load error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not load group permissions.' });
  }
});

router.post('/api/chat/group/permissions', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId, addMembersPolicy, shareGroupPolicy } = req.body || {};
    if (!['admins', 'everyone'].includes(addMembersPolicy) || !['admins', 'everyone'].includes(shareGroupPolicy)) {
      return res.status(400).json({ ok: false, msg: 'Invalid group permissions.' });
    }
    if (!(await requireGroupAdmin(chatId, userId))) return res.status(403).json({ ok: false, msg: 'Only group admins can change group permissions.' });
    const { rows: currentRows } = await pool.query(
      'SELECT add_members_policy, share_group_policy, join_code_max_uses FROM group_permissions WHERE chat_id = $1',
      [chatId],
    );
    const current = currentRows[0] || { add_members_policy: 'admins', share_group_policy: 'admins', join_code_max_uses: null };
    const { rows } = await pool.query(`
      INSERT INTO group_permissions(chat_id, add_members_policy, share_group_policy, join_code_max_uses, updated_at)
      VALUES($1, $2, $3, $4, NOW())
      ON CONFLICT(chat_id) DO UPDATE SET
        add_members_policy = EXCLUDED.add_members_policy,
        share_group_policy = EXCLUDED.share_group_policy,
        updated_at = NOW()
      RETURNING add_members_policy, share_group_policy, join_code_max_uses,
        (EXTRACT(EPOCH FROM updated_at) * 1000)::bigint AS updated_at
    `, [chatId, addMembersPolicy, shareGroupPolicy, current.join_code_max_uses]);
    const permissions = rows[0];
    const memberIds = await getGroupMemberIds(chatId);
    for (const memberId of memberIds) {
      await emitGroupActivity([memberId], 'group:permissions:updated', {
        chatId: String(chatId), permissions,
      }, userId);
    }
    const actor = await getUserLabel(userId);
    const changes = [];
    if (current.add_members_policy !== addMembersPolicy) {
      changes.push({
        content: addMembersPolicy === 'everyone'
          ? `${actor} allowed all members to add people.`
          : `${actor} restricted adding people to admins.`,
        systemEvent: {
          system_event: addMembersPolicy === 'everyone' ? 'group.add_members_allowed' : 'group.add_members_restricted',
          actorId: String(userId),
          actorName: actor,
          permissions,
        },
      });
    }
    if (current.share_group_policy !== shareGroupPolicy) {
      changes.push({
        content: shareGroupPolicy === 'everyone'
          ? `${actor} allowed all members to create and share group join codes.`
          : `${actor} restricted group join codes to admins.`,
        systemEvent: {
          system_event: shareGroupPolicy === 'everyone' ? 'group.invite_links_allowed' : 'group.invite_links_restricted',
          actorId: String(userId),
          actorName: actor,
          permissions,
        },
      });
    }
    for (const change of changes) await publishGroupSystemMessage(chatId, change.content, change.systemEvent);
    return res.json({ ok: true, permissions });
  } catch (error) {
    console.error('[group permissions update error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not update group permissions.' });
  }
});

router.post('/api/chat/group/add-member', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId, memberId } = req.body || {};
    if (!chatId || !memberId) return res.status(400).json({ ok: false, msg: 'Missing group or member info.' });
    const { rows: currentMembership } = await pool.query(`
      SELECT cm.role, cm.joined_at, gp.add_members_policy, gp.updated_at, c.destructed_at
      FROM chat_members cm
      JOIN chats c ON c.id = cm.chat_id AND c.type = 'group'
      LEFT JOIN group_permissions gp ON gp.chat_id = c.id
      WHERE cm.chat_id = $1 AND cm.user_id = $2
    `, [chatId, userId]);
    const member = currentMembership[0];
    if (member?.destructed_at) return res.status(410).json({ ok: false, msg: 'This group has been destructed.' });
    const canAddMembers = member && !member.destructed_at && (
      ['owner', 'admin'].includes(member.role)
      || (member.add_members_policy === 'everyone'
        && member.updated_at
        && new Date(member.joined_at).getTime() <= new Date(member.updated_at).getTime())
    );
    if (!canAddMembers) {
      return res.status(403).json({ ok: false, msg: 'Only admins or members allowed by group settings can add members.' });
    }

    const { rows: group } = await pool.query('SELECT id FROM chats WHERE id = $1 AND type = \'group\'', [chatId]);
    const { rows: targetUser } = await pool.query('SELECT id FROM users WHERE id = $1 AND acc_status = \'active\'', [memberId]);
    if (!group.length || !targetUser.length) return res.status(404).json({ ok: false, msg: 'Group or user not found.' });
    const { rows: existingMember } = await pool.query('SELECT 1 FROM chat_members WHERE chat_id = $1 AND user_id = $2', [chatId, memberId]);
    if (existingMember.length) {
      return res.status(409).json({ ok: false, msg: 'This user is already a member of the group.' });
    }

    const { rows } = await pool.query(`INSERT INTO chat_members (chat_id, user_id, role, joined_at) VALUES ($1, $2, 'member', NOW()) RETURNING *`, [chatId, memberId]);

    await rotateGroupEpoch(chatId, userId);
    const actor = await getUserLabel(userId);
    const addedMember = await getUserLabel(memberId);
    await publishGroupSystemMessage(chatId, `${actor} added ${addedMember} to the group.`, {
      system_event: 'group.member_added',
      actorId: String(userId),
      actorName: actor,
      targetId: String(memberId),
      targetName: addedMember,
    });
    return res.json({ ok: true, member: rows[0] });
  } catch (error) {
    console.error('[group add member error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not add member.' });
  }
});

router.post('/api/chat/group/invite-link', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId } = req.body || {};
    const { rows } = await pool.query(`
      SELECT cm.role, cm.joined_at, gp.share_group_policy, gp.updated_at, c.destructed_at
      FROM chat_members cm
      JOIN chats c ON c.id = cm.chat_id AND c.type = 'group'
      LEFT JOIN group_permissions gp ON gp.chat_id = c.id
      WHERE cm.chat_id = $1 AND cm.user_id = $2
    `, [chatId, userId]);
    const member = rows[0];
    if (member?.destructed_at) return res.status(410).json({ ok: false, msg: 'This group has been destructed.' });
    const isAdmin = member && ['owner', 'admin'].includes(member.role);
    const canShare = !member?.destructed_at && (isAdmin || (
      member?.share_group_policy === 'everyone'
      && member?.updated_at
      && new Date(member.joined_at).getTime() <= new Date(member.updated_at).getTime()
    ));
    if (!canShare) return res.status(403).json({ ok: false, msg: 'Only group admins or eligible members can create invite links.' });
    const { rows: invite } = await pool.query(
      'INSERT INTO group_invite_links(chat_id, created_by) VALUES($1, $2) RETURNING id',
      [chatId, userId],
    );
    return res.status(201).json({ ok: true, inviteId: invite[0].id });
  } catch (error) {
    console.error('[group invite link error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not create a group invite link.' });
  }
});

router.post('/api/chat/group/join-code', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId } = req.body || {};
    const { rows } = await pool.query(`
      SELECT cm.role, gp.share_group_policy, gp.join_code_max_uses,
        c.destructed_at
      FROM chat_members cm
      JOIN chats c ON c.id = cm.chat_id AND c.type = 'group'
      LEFT JOIN group_permissions gp ON gp.chat_id = c.id
      WHERE cm.chat_id = $1 AND cm.user_id = $2
    `, [chatId, userId]);
    const member = rows[0];
    const isAdmin = member && ['owner', 'admin'].includes(member.role);
    const canShare = isAdmin || member?.share_group_policy === 'everyone';
    if (!canShare) return res.status(403).json({ ok: false, msg: 'Only group admins or group members can create join codes.' });
    if (member.destructed_at) return res.status(410).json({ ok: false, msg: 'This group has been destructed.' });

    const joinCode = shortid.generate().toLowerCase();
    const { rows: created } = await pool.query(`
      INSERT INTO group_invite_links(chat_id, created_by, join_code, max_uses)
      VALUES ($1, $2, $3, $4)
      RETURNING join_code
    `, [chatId, userId, joinCode, member.join_code_max_uses]);
    return res.status(201).json({ ok: true, joinCode: created[0].join_code });
  } catch (error) {
    console.error('[group join code error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not create a group join code.' });
  }
});

const joinGroupWithCode = async (userId, joinCode) => {
  const client = await pool.connect();
  let invite;
  let addedMember = false;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`
      SELECT i.id, i.chat_id, i.max_uses, i.use_count, c.name, c.avatar, c.destructed_at
      FROM group_invite_links i
      JOIN chats c ON c.id = i.chat_id AND c.type = 'group'
      WHERE LOWER(i.join_code) = LOWER($1)
      FOR UPDATE OF i
    `, [joinCode.trim()]);
    invite = rows[0];
    if (!invite) {
      await client.query('ROLLBACK');
      return { status: 404, body: { ok: false, msg: 'This group join code is invalid.' } };
    }
    if (invite.destructed_at) {
      await client.query('ROLLBACK');
      return { status: 410, body: { ok: false, msg: 'This group has been destructed.' } };
    }
    const { rows: activeUsers } = await client.query(
      'SELECT id FROM users WHERE id = $1 AND acc_status = \'active\'',
      [userId],
    );
    if (!activeUsers.length) {
      await client.query('ROLLBACK');
      return { status: 403, body: { ok: false, msg: 'Your account cannot join this group.' } };
    }
    const { rows: existing } = await client.query(
      'SELECT 1 FROM chat_members WHERE chat_id = $1 AND user_id = $2',
      [invite.chat_id, userId],
    );
    if (!existing.length && invite.max_uses !== null && Number(invite.use_count) >= Number(invite.max_uses)) {
      await client.query('ROLLBACK');
      return { status: 410, body: { ok: false, msg: 'This group join code has already been used.' } };
    }
    if (!existing.length) {
      const { rows: added } = await client.query(`
        INSERT INTO chat_members(chat_id, user_id, role, joined_at)
        VALUES ($1, $2, 'member', NOW())
        ON CONFLICT(chat_id, user_id) DO NOTHING
        RETURNING user_id
      `, [invite.chat_id, userId]);
      if (added.length) {
        await client.query(
          'UPDATE group_invite_links SET use_count = use_count + 1 WHERE id = $1',
          [invite.id],
        );
        await rotateGroupEpoch(invite.chat_id, userId, client);
        addedMember = true;
      }
    }
    await client.query('COMMIT');
    if (addedMember) {
      const joiningMember = await getUserLabel(userId);
      await publishGroupSystemMessage(invite.chat_id, `${joiningMember} joined the group.`, {
        system_event: 'group.member_joined',
        actorId: String(userId),
        actorName: joiningMember,
      });
    }
    return {
      status: 200,
      body: { ok: true, chatId: invite.chat_id, name: invite.name, avatar: invite.avatar },
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

router.post('/api/chat/group/join', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { inviteId, joinCode } = req.body || {};
    if (typeof joinCode === 'string' && joinCode.trim()) {
      const result = await joinGroupWithCode(userId, joinCode);
      return res.status(result.status).json(result.body);
    }
    const { rows: invitations } = await pool.query(`
      SELECT i.chat_id, i.created_by, c.name, c.avatar, c.destructed_at, creator.role AS creator_role,
        creator.joined_at AS creator_joined_at,
        gp.share_group_policy, gp.updated_at AS policy_updated_at
      FROM group_invite_links i
      JOIN chats c ON c.id = i.chat_id AND c.type = 'group'
      JOIN chat_members creator ON creator.chat_id = i.chat_id AND creator.user_id = i.created_by
      LEFT JOIN group_permissions gp ON gp.chat_id = i.chat_id
      WHERE i.id = $1
    `, [inviteId]);
    const invite = invitations[0];
    if (!invite) return res.status(404).json({ ok: false, msg: 'This group invite is invalid or expired.' });
    if (invite.destructed_at) return res.status(410).json({ ok: false, msg: 'This group has been destructed.' });
    const creatorIsAdmin = ['owner', 'admin'].includes(invite.creator_role);
    const memberInviteStillAllowed = invite.share_group_policy === 'everyone'
      && invite.policy_updated_at
      && new Date(invite.creator_joined_at).getTime() <= new Date(invite.policy_updated_at).getTime();
    if (!creatorIsAdmin && !memberInviteStillAllowed) {
      return res.status(403).json({ ok: false, msg: 'This group is not accepting members from this invite link.' });
    }
    const { rows: activeUser } = await pool.query('SELECT id FROM users WHERE id = $1 AND acc_status = \'active\'', [userId]);
    if (!activeUser.length) return res.status(403).json({ ok: false, msg: 'Your account cannot join this group.' });
    const { rows: existing } = await pool.query('SELECT 1 FROM chat_members WHERE chat_id = $1 AND user_id = $2', [invite.chat_id, userId]);
    if (!existing.length) {
      const { rows: added } = await pool.query(`
        INSERT INTO chat_members(chat_id, user_id, role, joined_at)
        VALUES($1, $2, 'member', NOW())
        ON CONFLICT(chat_id, user_id) DO NOTHING
        RETURNING user_id, role, joined_at
      `, [invite.chat_id, userId]);
      if (added.length) {
        await rotateGroupEpoch(invite.chat_id, userId);
        const joiningMember = await getUserLabel(userId);
        await publishGroupSystemMessage(invite.chat_id, `${joiningMember} joined the group.`, {
          system_event: 'group.member_joined',
          actorId: String(userId),
          actorName: joiningMember,
        });
      }
    }
    return res.json({ ok: true, chatId: invite.chat_id, name: invite.name, avatar: invite.avatar });
  } catch (error) {
    console.error('[group join error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not join this group.' });
  }
});

router.post('/api/chat/group/kick', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId, memberId } = req.body || {};
    if (!memberId || memberId === userId) return res.status(403).json({ ok: false, msg: 'Only group admins can remove other members.' });
    const client = await pool.connect();
    let recipients = [];
    try {
      await client.query('BEGIN');
      const { rows: actor } = await client.query(`
        SELECT c.id FROM chats c
        JOIN chat_members actor_member ON actor_member.chat_id = c.id AND actor_member.user_id = $2
        WHERE c.id = $1 AND c.type = 'group' AND actor_member.role IN ('owner', 'admin')
        FOR UPDATE OF c, actor_member
      `, [chatId, userId]);
      if (!actor.length) {
        await client.query('ROLLBACK');
        return res.status(403).json({ ok: false, msg: 'Only group admins can remove other members.' });
      }
      const { rows: removed } = await client.query(`
        DELETE FROM chat_members
        WHERE chat_id = $1 AND user_id = $2 AND role <> 'owner'
        RETURNING user_id
      `, [chatId, memberId]);
      if (!removed.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, msg: 'Member not found.' });
      }
      const epoch = await rotateGroupEpoch(chatId, userId, client);
      await client.query('DELETE FROM pending_messages WHERE chat_id = $1 AND toUser = $2', [chatId, memberId]);
      const lifecycleEvent = {
        chatId: String(chatId),
        memberId: String(memberId),
        removedBy: String(userId),
        actor_id: String(userId),
        status: 'removed',
        epoch,
        timestamp: Date.now(),
      };
      recipients = [...new Set([String(memberId), ...(await getGroupMemberIds(chatId, client)).map(String)])];
      await enqueueGroupLifecycleEvent(client, recipients, 'group:member:removed', lifecycleEvent);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    deliverGroupLifecycleEvents(recipients);
    const actor = await getUserLabel(userId);
    const removedMember = await getUserLabel(memberId);
    await publishGroupSystemMessage(chatId, `${actor} removed ${removedMember} from the group.`, {
      system_event: 'group.member_removed',
      actorId: String(userId),
      actorName: actor,
      targetId: String(memberId),
      targetName: removedMember,
    });
    return res.json({ ok: true });
  } catch (error) {
    console.error('[group kick error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not remove member.' });
  }
});

router.post('/api/chat/group/leave', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId } = req.body || {};
    const client = await pool.connect();
    let recipients = [];
    try {
      await client.query('BEGIN');
      const { rows: membership } = await client.query(`
        SELECT cm.role FROM chat_members cm
        JOIN chats c ON c.id = cm.chat_id AND c.type = 'group'
        WHERE cm.chat_id = $1 AND cm.user_id = $2
        FOR UPDATE OF c, cm
      `, [chatId, userId]);
      if (!membership.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, msg: 'You are not in this group.' });
      }
      if (membership[0].role === 'owner') {
        await client.query('ROLLBACK');
        return res.status(400).json({ ok: false, msg: 'Assign another owner before leaving.' });
      }
      await client.query('DELETE FROM chat_members WHERE chat_id = $1 AND user_id = $2', [chatId, userId]);
      const epoch = await rotateGroupEpoch(chatId, userId, client);
      await client.query('DELETE FROM pending_messages WHERE chat_id = $1 AND toUser = $2', [chatId, userId]);
      const lifecycleEvent = {
        chatId: String(chatId),
        memberId: String(userId),
        removedBy: String(userId),
        actor_id: String(userId),
        status: 'left',
        epoch,
        timestamp: Date.now(),
      };
      recipients = [...new Set([String(userId), ...(await getGroupMemberIds(chatId, client)).map(String)])];
      await enqueueGroupLifecycleEvent(client, recipients, 'group:member:removed', lifecycleEvent);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    deliverGroupLifecycleEvents(recipients);
    const member = await getUserLabel(userId);
    await publishGroupSystemMessage(chatId, `${member} left the group.`, {
      system_event: 'group.member_left',
      actorId: String(userId),
      actorName: member,
    });
    return res.json({ ok: true });
  } catch (error) {
    console.error('[group leave error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not leave group.' });
  }
});

router.post('/api/chat/group/name', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId, name } = req.body || {};
    const nextName = typeof name === 'string' ? name.trim().slice(0, 80) : '';
    if (!(await requireGroupAdmin(chatId, userId)) || !nextName) return res.status(403).json({ ok: false, msg: 'Only group admins can change the group name.' });
    await pool.query('UPDATE chats SET name = $1 WHERE id = $2 AND type = \'group\'', [nextName, chatId]);
    await emitGroupSettingsUpdate(chatId, { type: 'name', name: nextName }, userId);
    return res.json({ ok: true, name: nextName });
  } catch (error) {
    console.error('[group name error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not update group name.' });
  }
});

router.post('/api/chat/group/profile', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId, avatar } = req.body || {};
    if (!(await requireGroupAdmin(chatId, userId)) || typeof avatar !== 'string') return res.status(403).json({ ok: false, msg: 'Only group admins can change the group icon.' });
    await pool.query('UPDATE chats SET avatar = $1 WHERE id = $2 AND type = \'group\'', [avatar, chatId]);
    await emitGroupSettingsUpdate(chatId, { type: 'icon', avatar }, userId);
    return res.json({ ok: true, avatar });
  } catch (error) {
    console.error('[group profile error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not update group icon.' });
  }
});

router.post('/api/chat/group/disappearing', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId, duration } = req.body || {};
    const allowedDurations = [0, 25200000, 50400000, 86400000, 259200000, 1209600000, 2592000000, 7776000000];
    const durationMs = Number(duration);
    if (!allowedDurations.includes(durationMs) || !(await requireGroupAdmin(chatId, userId))) {
      return res.status(403).json({ ok: false, msg: 'Only group admins can change disappearing-message settings.' });
    }
    await pool.query(`
      UPDATE chats SET disappearing_enabled = ($2::bigint > 0),
        disappearing_duration = CASE WHEN $2::bigint > 0 THEN ($2::bigint * INTERVAL '1 millisecond') ELSE NULL END
      WHERE id = $1 AND type = 'group'
    `, [chatId, durationMs]);
    const uiIndex = allowedDurations.indexOf(durationMs) + 1;
    await emitGroupSettingsUpdate(chatId, { type: 'disappearing', duration: durationMs, ui_index: uiIndex }, userId);
    return res.json({ ok: true });
  } catch (error) {
    console.error('[group disappearing settings error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not update disappearing-message settings.' });
  }
});

router.post('/api/chat/group/change-requests', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId, type, payload } = req.body || {};
    if (!chatId || !['name', 'icon', 'disappearing'].includes(type) || !payload || typeof payload !== 'object') {
      return res.status(400).json({ ok: false, msg: 'Invalid group change request.' });
    }
    const { rows: membership } = await pool.query(`
      SELECT cm.role FROM chat_members cm JOIN chats c ON c.id = cm.chat_id
      WHERE cm.chat_id = $1 AND cm.user_id = $2 AND c.type = 'group'
    `, [chatId, userId]);
    if (!membership.length) return res.status(403).json({ ok: false, msg: 'You are not a member of this group.' });
    if (['owner', 'admin'].includes(membership[0].role)) {
      return res.status(400).json({ ok: false, msg: 'Admins should apply group changes directly.' });
    }

    let requestPayload;
    if (type === 'name') {
      const name = typeof payload.name === 'string' ? payload.name.trim().slice(0, 80) : '';
      if (!name) return res.status(400).json({ ok: false, msg: 'Enter a valid group name.' });
      requestPayload = { name };
    } else if (type === 'icon') {
      const avatar = typeof payload.avatar === 'string' ? payload.avatar : '';
      if (!avatar || avatar.length > 2048) return res.status(400).json({ ok: false, msg: 'Choose a valid group icon.' });
      requestPayload = { avatar };
    } else {
      const duration = Number(payload.duration);
      const uiIndex = Number(payload.ui_index);
      const allowedDurations = [0, 25200000, 50400000, 86400000, 259200000, 1209600000, 2592000000, 7776000000];
      if (!allowedDurations.includes(duration) || !Number.isInteger(uiIndex) || uiIndex !== allowedDurations.indexOf(duration) + 1) {
        return res.status(400).json({ ok: false, msg: 'Choose a valid disappearing-message duration.' });
      }
      requestPayload = { duration, ui_index: uiIndex };
    }

    const { rows } = await pool.query(`
      INSERT INTO group_change_requests(chat_id, requested_by, request_type, payload)
      VALUES($1, $2, $3, $4::jsonb)
      RETURNING id, chat_id, request_type, payload, status, created_at
    `, [chatId, userId, type, JSON.stringify(requestPayload)]);
    if (globalThis.__qikchatIO) {
      const { rows: admins } = await pool.query(
        `SELECT user_id FROM chat_members WHERE chat_id = $1 AND role IN ('owner', 'admin')`,
        [chatId],
      );
      for (const admin of admins) {
        await emitGroupActivity([admin.user_id], 'group:change-request:created', {
          chatId: String(chatId),
        }, userId);
      }
    }
    return res.status(201).json({ ok: true, request: rows[0] });
  } catch (error) {
    console.error('[group change request error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not submit the group change request.' });
  }
});

router.get('/api/chat/group/change-requests', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const { chatId } = req.query;
    if (!(await requireGroupAdmin(chatId, userId))) return res.status(403).json({ ok: false, msg: 'Only group admins can review requests.' });
    const { rows } = await pool.query(`
      SELECT r.id, r.chat_id, r.requested_by, r.request_type, r.payload, r.status, r.created_at,
        u.name AS requester_name, u.qiktag AS requester_qiktag, u.avatar AS requester_avatar
      FROM group_change_requests r JOIN users u ON u.id = r.requested_by
      WHERE r.chat_id = $1 AND r.status = 'pending'
      ORDER BY r.created_at ASC
    `, [chatId]);
    return res.json({ ok: true, requests: rows });
  } catch (error) {
    console.error('[group change request list error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not load group change requests.' });
  }
});

router.post('/api/chat/group/change-requests/:requestId/review', VerifToken, async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = getAuthenticatedUserId(req.user);
    const approve = req.body?.approve === true;
    await client.query('BEGIN');
    const { rows } = await client.query(`
      SELECT * FROM group_change_requests
      WHERE id = $1 AND status = 'pending'
      FOR UPDATE
    `, [req.params.requestId]);
    const request = rows[0];
    if (!request) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, msg: 'This request is no longer pending.' });
    }
    const { rows: admin } = await client.query(`
      SELECT 1 FROM chat_members
      WHERE chat_id = $1 AND user_id = $2 AND role IN ('owner', 'admin')
    `, [request.chat_id, userId]);
    if (!admin.length) {
      await client.query('ROLLBACK');
      return res.status(403).json({ ok: false, msg: 'Only group admins can review requests.' });
    }

    const payload = request.payload;
    if (approve && request.request_type === 'name') {
      await client.query('UPDATE chats SET name = $1 WHERE id = $2', [payload.name, request.chat_id]);
    } else if (approve && request.request_type === 'icon') {
      await client.query('UPDATE chats SET avatar = $1 WHERE id = $2', [payload.avatar, request.chat_id]);
    } else if (approve && request.request_type === 'disappearing') {
      await client.query(`
        UPDATE chats SET disappearing_enabled = ($2::bigint > 0),
          disappearing_duration = CASE WHEN $2::bigint > 0 THEN ($2::bigint * INTERVAL '1 millisecond') ELSE NULL END
        WHERE id = $1
      `, [request.chat_id, payload.duration]);
    }
    await client.query(`
      UPDATE group_change_requests SET status = $1, reviewed_by = $2, reviewed_at = NOW()
      WHERE id = $3
    `, [approve ? 'approved' : 'rejected', userId, request.id]);
    await client.query('COMMIT');

    if (approve) {
      const update = request.request_type === 'name'
        ? { type: 'name', name: payload.name }
        : request.request_type === 'icon'
          ? { type: 'icon', avatar: payload.avatar }
          : { type: 'disappearing', duration: payload.duration, ui_index: payload.ui_index };
      await emitGroupSettingsUpdate(request.chat_id, update, userId);
    } else {
      const reviewer = await getUserLabel(userId);
      const requester = await getUserLabel(request.requested_by);
      const requestedThing = request.request_type === 'name'
        ? 'the group name change'
        : request.request_type === 'icon'
          ? 'the group icon change'
          : 'the disappearing-message change';
      await publishGroupSystemMessage(request.chat_id, `${reviewer} declined ${requester}'s request to change ${requestedThing}.`, {
        system_event: 'group.request_declined',
        actorId: String(userId),
        actorName: reviewer,
        targetId: String(request.requested_by),
        targetName: requester,
        requestedThing: request.request_type,
      });
    }
    return res.json({ ok: true, status: approve ? 'approved' : 'rejected' });
  } catch (error) {
    await client.query('ROLLBACK').catch((rollbackError) => console.error('[group request rollback error]', rollbackError));
    console.error('[group change request review error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not review the group change request.' });
  } finally {
    client.release();
  }
});

router.post('/api/chat/create_group', VerifToken, async (req, res) => {
  try {
    const ownerId = getAuthenticatedUserId(req.user);
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : '';
    const memberIds = Array.isArray(req.body?.memberIds) ? [...new Set(req.body.memberIds.filter((id) => typeof id === 'string' && id.trim()))] : [];
    if (!ownerId || !name || !memberIds.length) return res.status(400).json({ ok: false, msg: 'A name and at least one member are required.' });
    if (memberIds.length > 199) return res.status(400).json({ ok: false, msg: 'Groups cannot have more than 200 members.' });
    const chatId = await createGroupChat(ownerId, name, null, memberIds.filter((id) => id !== ownerId));
    return res.status(201).json({ ok: true, chatId, name });
  } catch (error) {
    console.error('[create group error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not create the group.' });
  }
});

router.post('/api/chat/report-message', VerifToken, async (req, res) => {
  let client;
  let transactionStarted = false;
  try {
    const reporterId = getAuthenticatedUserId(req.user);
    const chatId = req.body?.chatId;
    const messageId = req.body?.messageId;
    const message = req.body?.message;
    if (
      !isUuid(reporterId) ||
      !isUuid(chatId) ||
      typeof messageId !== 'string' ||
      !messageId.trim() ||
      messageId.length > 200 ||
      !message ||
      typeof message !== 'object' ||
      Array.isArray(message) ||
      message.id !== messageId ||
      message.deleted === true ||
      message.status === 'Deleted' ||
      typeof message.type !== 'string' ||
      !message.type.trim() ||
      message.type === 'system' ||
      message.type.length > 40 ||
      (message.content != null && (typeof message.content !== 'string' || message.content.length > 20000)) ||
      !isUuid(message.sender_id) ||
      !isUuid(message.chat_id) ||
      String(message.chat_id) !== chatId ||
      (Array.isArray(message.attachments) && message.attachments.length > 20)
    ) {
      return res.status(400).json({ ok: false, msg: 'Invalid message report.' });
    }

    const sourceAttachments = Array.isArray(message.attachments) ? message.attachments : [];
    const requestOrigin = `${req.protocol}://${req.get('host')}`;
    const attachmentCandidates = sourceAttachments.map((attachment) => {
      if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) return null;
      const media = uploadedMediaUrl(attachment.remote_uri || attachment.uri, requestOrigin);
      return media ? { attachment, ...media } : null;
    }).filter(Boolean);
    const contentMediaValue = mediaUrlFromValue(message.content_url);
    const contentMedia = uploadedMediaUrl(contentMediaValue, requestOrigin);
    const allMedia = [...attachmentCandidates, ...(contentMedia ? [contentMedia] : [])];
    const mediaFilenames = [...new Set(allMedia.map((media) => media.filename))];

    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;
    const rejectReport = async (status, msg) => {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(status).json({ ok: false, msg });
    };

    const { rows: references } = await client.query(`
      SELECT reference.sender_id
      FROM chat_message_refs reference
      JOIN chats chat ON chat.id = reference.chat_id
      WHERE reference.id = $1
        AND reference.chat_id = $2
        AND reference.sender_id <> $3
        AND EXISTS (
          SELECT 1 FROM chat_members
          WHERE chat_id = reference.chat_id AND user_id = $3
        )
        AND EXISTS (
          SELECT 1 FROM chat_members
          WHERE chat_id = reference.chat_id AND user_id = reference.sender_id
        )
      LIMIT 1
    `, [messageId, chatId, reporterId]);
    const reference = references[0];
    if (!reference) return await rejectReport(404, 'Message not found in a chat you belong to.');
    if (String(message.sender_id) !== String(reference.sender_id)) {
      return await rejectReport(400, 'Message sender does not match the chat record.');
    }

    const { rows: verifiedMedia } = mediaFilenames.length
      ? await client.query(`
          SELECT filename
          FROM message_media_refs
          WHERE message_id = $1 AND sender_id = $2 AND filename = ANY($3::text[])
          FOR KEY SHARE
        `, [messageId, reference.sender_id, mediaFilenames])
      : { rows: [] };
    const verifiedFilenames = new Set(verifiedMedia.map(({ filename }) => filename));
    const reportedAttachments = attachmentCandidates
      .filter(({ filename }) => verifiedFilenames.has(filename))
      .map(({ attachment, url }) => ({
        type: typeof attachment.type === 'string' ? attachment.type.slice(0, 40) : 'media',
        uri: url,
        ...(Number.isFinite(Number(attachment.width)) ? { width: Number(attachment.width) } : {}),
        ...(Number.isFinite(Number(attachment.height)) ? { height: Number(attachment.height) } : {}),
        ...(Number.isFinite(Number(attachment.duration)) ? { duration: Number(attachment.duration) } : {}),
        ...(Number.isFinite(Number(attachment.size)) ? { size: Number(attachment.size) } : {}),
      }));
    const contentMediaVerified = Boolean(contentMedia && verifiedFilenames.has(contentMedia.filename));
    const mediaUnavailableCount = Math.max(0, sourceAttachments.length - reportedAttachments.length)
      + (contentMediaValue && !contentMedia ? 1 : 0)
      + (contentMedia && !contentMediaVerified ? 1 : 0);
    const reportedContentUrl = contentMediaVerified
      ? JSON.stringify({ uri: contentMedia.url })
      : null;
    const snapshot = {
      id: messageId,
      chat_id: chatId,
      sender_id: reference.sender_id,
      type: message.type,
      content: message.content ?? null,
      content_url: reportedContentUrl,
      attachments: reportedAttachments,
      media_unavailable_count: mediaUnavailableCount,
      reply_to: typeof message.reply_to === 'string' ? message.reply_to.slice(0, 200) : null,
      created_at: Number.isFinite(Number(message.created_at)) ? Number(message.created_at) : null,
      disappearing_millisecs: Number.isFinite(Number(message.disappearing_millisecs))
        ? Number(message.disappearing_millisecs)
        : null,
    };
    if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > 64 * 1024) {
      return await rejectReport(400, 'Message evidence is too large to submit.');
    }

    const { rows } = await client.query(`
      INSERT INTO abuse_reports (
        reporter_id, chat_id, reported_user_id, encrypted_evidence, message_ids, message_snapshot
      )
      VALUES ($1, $2, $3, '', jsonb_build_array($4::text), $5::jsonb)
      RETURNING id
    `, [reporterId, chatId, reference.sender_id, messageId, JSON.stringify(snapshot)]);
    const verifiedFilenamesList = [...verifiedFilenames];
    if (verifiedFilenamesList.length) {
      await client.query(`
        INSERT INTO message_media_refs(message_id, sender_id, filename)
        SELECT $1, $2, media.filename
        FROM unnest($3::text[]) AS media(filename)
        ON CONFLICT DO NOTHING
      `, [rows[0].id, reference.sender_id, verifiedFilenamesList]);
    }
    await client.query('COMMIT');
    transactionStarted = false;
    return res.json({ ok: true, reportId: rows[0].id, mediaUnavailableCount });
  } catch (error) {
    if (client && transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('[report message rollback error]', rollbackError?.message || rollbackError);
      }
    }
    console.error('[report message error]', error?.message || error);
    return res.status(500).json({ ok: false, msg: 'Could not submit the message report.' });
  } finally {
    client?.release();
  }
});

router.post('/api/chat/report', VerifToken, async (req, res) => {
  try {
    const reporterId = getAuthenticatedUserId(req.user);
    const reportedUserId = req.body?.reportedUserId;
    const chatId = req.body?.chatId || null;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    const isCustomOtherReason = reason.startsWith('Other: ')
      && reason.length <= 500
      && Boolean(reason.slice('Other: '.length).trim());
    if (!isUuid(reporterId) || !isUuid(reportedUserId) || reporterId === reportedUserId || (chatId && !isUuid(chatId))
      || (!accountReportReasons.has(reason) && !isCustomOtherReason)) {
      return res.status(400).json({ ok: false, msg: 'Choose a valid report reason.' });
    }
    if (chatId) {
      const { rows } = await pool.query(`
        SELECT 1
        FROM chats c
        WHERE c.id = $1
          AND EXISTS (SELECT 1 FROM chat_members WHERE chat_id = c.id AND user_id = $2)
          AND EXISTS (SELECT 1 FROM chat_members WHERE chat_id = c.id AND user_id = $3)
      `, [chatId, reporterId, reportedUserId]);
      if (!rows.length) return res.status(403).json({ ok: false, msg: 'The reported user must share this chat with you.' });
    }
    await pool.query('INSERT INTO user_reports (reporter_id, reported_user_id, reason, chat_id) VALUES ($1, $2, $3, $4)', [reporterId, reportedUserId, reason, chatId]);
    try {
      const { rows } = await pool.query(`
        SELECT
          reporter.name AS reporter_name,
          reported.name AS reported_name
        FROM users reporter
        JOIN users reported ON reported.id = $2
        WHERE reporter.id = $1
        LIMIT 1
      `, [reporterId, reportedUserId]);
      await sendAccountReportToDeveloper({
        reporterId,
        reporterName: rows[0]?.reporter_name,
        reportedName: rows[0]?.reported_name,
        reportedUserId,
        reason,
      });
    } catch (notificationError) {
      console.error('[account report developer email error]', notificationError?.message || notificationError);
    }
    return res.json({ ok: true });
  } catch (error) {
    console.error('[report user error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not submit the report.' });
  }
});

router.post('/api/chat/block', VerifToken, async (req, res) => {
  try {
    const userId = getAuthenticatedUserId(req.user);
    const blockedUserId = req.body?.blockedUserId;
    const isUuid = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
    if (!isUuid(userId) || !isUuid(blockedUserId) || userId === blockedUserId) return res.status(400).json({ ok: false, msg: 'Invalid block request.' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO blocked_users (user_id, blocked_user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [userId, blockedUserId]);
      await client.query('DELETE FROM chat_requests WHERE (sender_id = $1 AND receiver_id = $2) OR (sender_id = $2 AND receiver_id = $1)', [userId, blockedUserId]);
      await client.query('DELETE FROM user_follows WHERE (follower_id = $1 AND followed_id = $2) OR (follower_id = $2 AND followed_id = $1)', [userId, blockedUserId]);
      await client.query('DELETE FROM user_friends WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)', [userId, blockedUserId]);
      await client.query(`
        DELETE FROM pending_messages
        WHERE (sender_id = $1 AND toUser = $2)
           OR (sender_id = $2 AND toUser = $1)
      `, [userId, blockedUserId]);
      await client.query(`
        DELETE FROM private_message_status
        WHERE (sender_id = $1 AND recipient_id = $2)
           OR (sender_id = $2 AND recipient_id = $1)
      `, [userId, blockedUserId]);
      await client.query(`
        DELETE FROM user_notifications
        WHERE (recipient_id = $1 AND actor_id = $2)
           OR (recipient_id = $2 AND actor_id = $1)
      `, [userId, blockedUserId]);
      await client.query(`
        DELETE FROM pending_chat_events
        WHERE (recipient_id = $1 AND $3::text = ANY(ARRAY[
          payload->>'actor_id', payload->>'sender_id', payload->>'actorId',
          payload->>'removedBy', payload->>'addedBy', payload->>'updatedBy',
          payload->>'requestedBy', payload->>'user_id', payload->>'target_id',
          payload->>'targetId', payload->>'memberId'
        ]))
           OR (recipient_id = $2 AND $4::text = ANY(ARRAY[
          payload->>'actor_id', payload->>'sender_id', payload->>'actorId',
          payload->>'removedBy', payload->>'addedBy', payload->>'updatedBy',
          payload->>'requestedBy', payload->>'user_id', payload->>'target_id',
          payload->>'targetId', payload->>'memberId'
        ]))
      `, [userId, blockedUserId, blockedUserId, userId]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return res.json({ ok: true });
  } catch (error) {
    console.error('[block user error]', error);
    return res.status(500).json({ ok: false, msg: 'Could not block this user.' });
  }
});

export default router;
