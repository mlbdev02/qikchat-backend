import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import nodemailer from 'nodemailer'

const gzipAsync = promisify(gzip)
const MAX_COMPRESSED_EXPORT_BYTES = 15 * 1024 * 1024

const queryRows = async (client, text, values) => {
  const { rows } = await client.query(text, values)
  return rows
}

export async function buildAccountDataExport(client, userId) {
  const [account, settings, privacy, friends, blocks, bubbles, memberships, posts, replies, postReactions,
    replyLikes, chatMemberships, sentMessageMetadata, chatReactions, notifications, sessions, calls,
    chatRequests, userReports, bubbleReports, postReports, abuseReportMetadata] = await Promise.all([
    queryRows(client, `
      SELECT id, email, qiktag, name, avatar, is_pro, intro, profile_status, birthdate, tags,
             joined_at, read_receipts_enabled, online_status_visible, qiktag_discoverable,
             notification_preferences, acc_status, disabled_until
      FROM users WHERE id = $1
    `, [userId]),
    queryRows(client, 'SELECT read_receipts, allow_forwarding, allow_copying FROM user_settings WHERE user_id = $1', [userId]),
    queryRows(client, `
      SELECT last_seen_visibility, profile_photo_visibility, status_visibility
      FROM user_privacy_settings WHERE user_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT friend.qiktag, friend.name, relation.created_at AS friends_since
      FROM user_friends relation
      JOIN users friend ON friend.id = relation.friend_id AND friend.acc_status = 'active'
      WHERE relation.user_id = $1
      ORDER BY relation.created_at DESC, friend.qiktag
    `, [userId]),
    queryRows(client, `
      SELECT other.qiktag, other.name, blocked.blocked_at
      FROM blocked_users blocked JOIN users other ON other.id = blocked.blocked_user_id
      WHERE blocked.user_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT id, name, description, visibility, icon_url, cover_url, tags, countdown, created_at, expires_at
      FROM bubbles WHERE owner_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT bubble.name, member.role, member.notifications_muted, member.crossfeed_muted,
             member.bubble_muted, member.joined_at
      FROM bubble_members member JOIN bubbles bubble ON bubble.id = member.bubble_id
      WHERE member.user_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT id, bubble_id, caption, location, notifications_on, profile_access, allow_save,
             attachments, created_at, expires_at, deleted_at
      FROM bubble_posts WHERE author_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT id, post_id, parent_reply_id, thread_root_id, reply_type, body_text, attachment,
             created_at, deleted_at
      FROM bubble_post_replies WHERE author_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT post_id, reaction, created_at FROM bubble_post_reactions WHERE user_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT reply_id, created_at FROM bubble_post_reply_likes WHERE user_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT chat.type, chat.name, member.role, member.nickname, member.joined_at
      FROM chat_members member JOIN chats chat ON chat.id = member.chat_id
      WHERE member.user_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT id, chat_id, room_type, created_at FROM chat_message_refs
      WHERE sender_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT message_id, reaction, reacted_at FROM message_reactions WHERE user_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT type, bubble_id, post_id, reply_id, created_at, read_at
      FROM user_notifications WHERE recipient_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT device_name, auth_method, created_at, last_used_at, expires_at, revoked_at
      FROM auth_sessions WHERE user_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT call_id, kind, direction, status, started_at, ended_at, duration_ms
      FROM call_history history
      WHERE EXISTS (
        SELECT 1 FROM chat_members member
        WHERE member.chat_id = history.chat_id AND member.user_id = $1
      )
    `, [userId]),
    queryRows(client, `
      SELECT CASE WHEN sender_id = $1 THEN 'sent' ELSE 'received' END AS direction, created_at
      FROM chat_requests WHERE sender_id = $1 OR receiver_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT reason, created_at FROM user_reports WHERE reporter_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT bubble.name, report.reason, report.status, report.created_at
      FROM bubble_reports report JOIN bubbles bubble ON bubble.id = report.bubble_id
      WHERE report.reporter_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT post_id, reason, status, created_at
      FROM bubble_post_reports WHERE reporter_id = $1
    `, [userId]),
    queryRows(client, `
      SELECT id, created_at, status FROM abuse_reports WHERE reporter_id = $1
    `, [userId]),
  ])

  if (!account[0]) throw Object.assign(new Error('The account no longer exists.'), { status: 404 })

  return {
    format: 'qikchat-account-data-export',
    version: 1,
    generatedAt: new Date().toISOString(),
    account: account[0],
    settings: settings[0] || null,
    privacySettings: privacy[0] || null,
    relationships: { friends, blockedUsers: blocks },
    bubbles: { owned: bubbles, memberships },
    posts,
    replies,
    reactions: { posts: postReactions, replies: replyLikes, chatMessages: chatReactions },
    chats: {
      memberships: chatMemberships,
      sentMessageMetadata,
      calls,
      requests: chatRequests,
      messageBodiesIncluded: false,
    },
    notifications,
    loginSessions: sessions,
    reports: {
      accounts: userReports,
      bubbles: bubbleReports,
      posts: postReports,
      chatReportMetadata: abuseReportMetadata,
    },
    limitations: [
      'Chat message bodies are not included because QikChat does not retain them as server-side message history.',
      'Encrypted chat-report evidence is not included.',
      'This export does not include copies held by other users or in third-party cloud backups.',
    ],
  }
}

export async function createCompressedAccountDataExport(data) {
  const compressed = await gzipAsync(Buffer.from(JSON.stringify(data, null, 2)))
  if (compressed.length > MAX_COMPRESSED_EXPORT_BYTES) {
    throw Object.assign(new Error('The data export is too large to send by email.'), { status: 413 })
  }
  return compressed
}

export async function sendAccountDataExportEmail(email, compressedExport) {
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
    throw new Error('Email delivery is not configured.')
  }

  const transporter = nodemailer.createTransport({
    host: process.env.EMAIL_HOST || 'smtp.gmail.com',
    port: Number(process.env.EMAIL_PORT || 465),
    secure: true, // true for 465, false for other ports
    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
  })
  const date = new Date().toISOString().slice(0, 10)

  await transporter.sendMail({
    from: `"QikChat" <${process.env.EMAIL_USER}>`,
    to: email,
    subject: 'Your QikChat data export',
    text: 'Your requested QikChat account data is attached as a compressed JSON file. Keep it private and delete it when you no longer need it. Chat message bodies and copies held by other users or third-party cloud backups are not included.',
    attachments: [{
      filename: `qikchat-data-export-${date}.json.gz`,
      content: compressedExport,
      contentType: 'application/gzip',
    }],
  })
}
