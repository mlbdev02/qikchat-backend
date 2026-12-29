import Router from 'express'
import { createHmac } from 'crypto'
import { pool } from '../../db/db.js'
import VerifToken from '../../security/VerifJwt.js'

const router = Router()
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const getAuthenticatedUserId = (user) => typeof user === 'string'
  ? user
  : user?.id || user?.user_id || user?.sub

router.post('/api/chat/polls/state', VerifToken, async (req, res) => {
  const userId = getAuthenticatedUserId(req.user)
  const chatId = req.body?.chat_id
  const messageIds = req.body?.messageIds
  if (!uuidPattern.test(String(chatId || '')) || !Array.isArray(messageIds) || !messageIds.length
    || messageIds.length > 100 || messageIds.some((id) => typeof id !== 'string' || id.length > 256)) {
    return res.status(400).json({ ok: false, msg: 'Provide a chat ID and up to 100 poll message IDs.' })
  }
  let client
  try {
    client = await pool.connect()
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const { rows: membership } = await client.query(
      'SELECT 1 FROM chat_members WHERE chat_id = $1 AND user_id = $2',
      [chatId, userId],
    )
    if (!membership.length) {
      await client.query('COMMIT')
      return res.status(404).json({ ok: false, msg: 'Chat not found.' })
    }
    const { rows: polls } = await client.query(`
      SELECT message_id, anonymous_voting, allow_multiple_options, expires_at,
        (EXTRACT(EPOCH FROM updated_at) * 1000000)::BIGINT AS activity_at
      FROM chat_polls
      WHERE chat_id = $1 AND message_id = ANY($2::text[])
        AND updated_at > NOW() - INTERVAL '14 days'
        AND (expires_at IS NULL OR expires_at > (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT)
    `, [chatId, [...new Set(messageIds)]])
    const pollIds = polls.map(({ message_id }) => String(message_id))
    const votesByPoll = new Map(pollIds.map((id) => [id, { votes: {}, voters: {} }]))
    if (pollIds.length) {
      const { rows: votes } = await client.query(`
        SELECT message_id, voter_key, option_indices, voter
        FROM chat_poll_votes
        WHERE message_id = ANY($1::text[])
        ORDER BY updated_at ASC
      `, [pollIds])
      for (const vote of votes) {
        const messageId = String(vote.message_id)
        const state = votesByPoll.get(messageId)
        const poll = polls.find((candidate) => String(candidate.message_id) === messageId)
        if (!state || !poll) continue
        const storedKey = String(vote.voter_key)
        const ownAnonymousKey = 'anon_' + createHmac('sha256', process.env.JWT_SECRET)
          .update(messageId + ':' + String(userId))
          .digest('hex')
        const clientKey = poll.anonymous_voting && ownAnonymousKey === storedKey
          ? String(userId)
          : storedKey
        state.votes[clientKey] = poll.allow_multiple_options
          ? vote.option_indices.map(Number)
          : Number(vote.option_indices[0])
        if (vote.voter) state.voters[clientKey] = vote.voter
      }
    }
    await client.query('COMMIT')
    return res.json({
      ok: true,
      polls: polls.map((poll) => ({
        message_id: String(poll.message_id),
        expires_at: poll.expires_at === null ? null : Number(poll.expires_at),
        activity_at: Number(poll.activity_at),
        ...votesByPoll.get(String(poll.message_id)),
      })),
    })
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => undefined)
    console.error('Could not load poll state:', error?.message || error)
    return res.status(500).json({ ok: false, msg: 'Could not load poll state.' })
  } finally {
    client?.release()
  }
})

export default router
