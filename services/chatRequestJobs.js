import { pool } from '../db/db.js'

const CHAT_REQUEST_CLEANUP_INTERVAL_MS = 60 * 60 * 1000

export async function expireChatRequests() {
  const { rowCount } = await pool.query('DELETE FROM chat_requests WHERE expires_at <= NOW()')
  return rowCount
}

export function startChatRequestCleanup() {
  const cleanup = () => {
    void expireChatRequests().catch((error) => {
      console.error('Could not clean up expired chat requests:', error?.message || error)
    })
  }
  cleanup()
  return setInterval(cleanup, CHAT_REQUEST_CLEANUP_INTERVAL_MS)
}
