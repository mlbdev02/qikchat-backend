import assert from 'node:assert/strict'
import { gunzip } from 'node:zlib'
import { promisify } from 'node:util'
import test from 'node:test'
import {
  buildAccountDataExport,
  createCompressedAccountDataExport,
} from '../services/accountDataExport.js'

const gunzipAsync = promisify(gunzip)

test('account data export contains profile and owned content without password hashes', async () => {
  const client = {
    async query(text) {
      if (text.includes('FROM users WHERE id = $1')) {
        assert.doesNotMatch(text, /password_hash/)
        return {
          rows: [{
            id: 'user-id',
            email: 'user@example.com',
            qiktag: 'sample',
            name: 'Sample User',
          }],
        }
      }
      if (text.includes('FROM bubble_posts WHERE author_id = $1')) {
        return { rows: [{ id: 'post-id', caption: 'My post' }] }
      }
      return { rows: [] }
    },
  }

  const data = await buildAccountDataExport(client, 'user-id')
  const archive = await createCompressedAccountDataExport(data)
  const restored = JSON.parse((await gunzipAsync(archive)).toString('utf8'))

  assert.equal(restored.account.email, 'user@example.com')
  assert.deepEqual(restored.posts, [{ id: 'post-id', caption: 'My post' }])
  assert.equal(restored.chats.messageBodiesIncluded, false)
  assert.equal('password_hash' in restored.account, false)
})
