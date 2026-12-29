import { createSign } from 'node:crypto'
import { connect } from 'node:http2'

let cachedProviderToken = ''
let cachedProviderTokenExpiresAt = 0

const toBase64Url = (value) => Buffer.from(value).toString('base64url')

const getApnsConfig = () => {
  const keyId = process.env.APNS_KEY_ID?.trim()
  const teamId = process.env.APNS_TEAM_ID?.trim()
  const bundleId = process.env.APNS_BUNDLE_ID?.trim()
  const environment = process.env.APNS_ENVIRONMENT?.trim().toLowerCase()
  const privateKey = process.env.APNS_PRIVATE_KEY?.replace(/\\n/g, '\n').trim()
  if (!keyId || !teamId || !bundleId || !privateKey || !['sandbox', 'production'].includes(environment)) {
    throw new Error('APNs is not configured. Set APNS_KEY_ID, APNS_TEAM_ID, APNS_BUNDLE_ID, APNS_PRIVATE_KEY, and APNS_ENVIRONMENT.')
  }
  return { keyId, teamId, bundleId, environment, privateKey }
}

const createProviderToken = ({ keyId, teamId, privateKey }) => {
  const now = Math.floor(Date.now() / 1000)
  if (cachedProviderToken && cachedProviderTokenExpiresAt > now + 60) return cachedProviderToken

  const unsignedToken = `${toBase64Url(JSON.stringify({ alg: 'ES256', kid: keyId }))}.${toBase64Url(JSON.stringify({ iss: teamId, iat: now }))}`
  const signer = createSign('SHA256')
  signer.update(unsignedToken)
  signer.end()
  const signature = signer.sign({ key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')
  cachedProviderToken = `${unsignedToken}.${signature}`
  cachedProviderTokenExpiresAt = now + 50 * 60
  return cachedProviderToken
}

const sendOne = (session, token, authorization, bundleId, notification) => new Promise((resolve, reject) => {
  const aps = {
    alert: { title: notification.title, body: notification.body },
    sound: notification.sound || 'default',
    ...(notification.data.categoryId ? { category: notification.data.categoryId } : {}),
    ...(notification.data.type === 'message' && notification.data.chatId
      ? { 'thread-id': String(notification.data.chatId) }
      : {}),
    ...(notification.mutableContent ? { 'mutable-content': 1 } : {}),
    ...(notification.backgroundSync ? { 'content-available': 1 } : {}),
  }
  const request = session.request({
    ':method': 'POST',
    ':path': `/3/device/${encodeURIComponent(token)}`,
    authorization: `bearer ${authorization}`,
    'apns-topic': bundleId,
    'apns-push-type': 'alert',
    'apns-priority': '10',
    'apns-expiration': String(Math.floor(Date.now() / 1000) + 60 * 60),
    ...(notification.collapseId ? { 'apns-collapse-id': String(notification.collapseId).slice(0, 64) } : {}),
    'content-type': 'application/json',
  })
  let status = 0
  const chunks = []
  request.on('response', (headers) => { status = Number(headers[':status'] || 0) })
  request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
  request.on('error', reject)
  request.on('end', () => {
    const responseBody = Buffer.concat(chunks).toString('utf8')
    let reason = ''
    try { reason = JSON.parse(responseBody)?.reason || '' } catch { /* APNs can return an empty body. */ }
    if (status === 200) return resolve({ success: true })
    if (status === 410 || reason === 'Unregistered' || reason === 'BadDeviceToken') {
      return resolve({ invalid: true })
    }
    resolve({ failed: true, status, reason })
  })
  request.end(JSON.stringify({
    aps,
    ...notification.data,
  }))
})

const sendVoipOne = (session, token, authorization, bundleId, incomingCall) => new Promise((resolve, reject) => {
  const request = session.request({
    ':method': 'POST',
    ':path': `/3/device/${encodeURIComponent(token)}`,
    authorization: `bearer ${authorization}`,
    'apns-topic': `${bundleId}.voip`,
    'apns-push-type': 'voip',
    'apns-priority': '10',
    'apns-expiration': '0',
    'content-type': 'application/json',
  })
  let status = 0
  const chunks = []
  request.on('response', (headers) => { status = Number(headers[':status'] || 0) })
  request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
  request.on('error', reject)
  request.on('end', () => {
    const responseBody = Buffer.concat(chunks).toString('utf8')
    let reason = ''
    try { reason = JSON.parse(responseBody)?.reason || '' } catch { /* APNs can return an empty body. */ }
    if (status === 200) return resolve({ success: true })
    if (status === 410 || reason === 'Unregistered' || reason === 'BadDeviceToken') return resolve({ invalid: true })
    resolve({ failed: true, status, reason })
  })
  request.end(JSON.stringify({ incomingCall }))
})

const sendBackgroundOne = (session, token, authorization, bundleId, data) => new Promise((resolve, reject) => {
  const request = session.request({
    ':method': 'POST',
    ':path': `/3/device/${encodeURIComponent(token)}`,
    authorization: `bearer ${authorization}`,
    'apns-topic': bundleId,
    'apns-push-type': 'background',
    'apns-priority': '5',
    'apns-expiration': String(Math.floor(Date.now() / 1000) + 90),
    'content-type': 'application/json',
  })
  let status = 0
  const chunks = []
  request.on('response', (headers) => { status = Number(headers[':status'] || 0) })
  request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
  request.on('error', reject)
  request.on('end', () => {
    const responseBody = Buffer.concat(chunks).toString('utf8')
    let reason = ''
    try { reason = JSON.parse(responseBody)?.reason || '' } catch { /* APNs can return an empty body. */ }
    if (status === 200) return resolve({ success: true })
    if (status === 410 || reason === 'Unregistered' || reason === 'BadDeviceToken') return resolve({ invalid: true })
    resolve({ failed: true, status, reason })
  })
  request.end(JSON.stringify({
    aps: { 'content-available': 1 },
    ...data,
  }))
})

export async function sendApnsNotifications(tokens, notification) {
  if (!tokens?.length) return { invalidTokens: [], failedCount: 0 }
  const config = getApnsConfig()
  const authorization = createProviderToken(config)
  const endpoint = config.environment === 'production'
    ? 'https://api.push.apple.com'
    : 'https://api.sandbox.push.apple.com'
  const session = connect(endpoint)
  session.on('error', (error) => {
    console.error('[APNs connection error]', error?.message || error)
  })
  try {
    const results = await Promise.all(tokens.map((token) => sendOne(
      session,
      token,
      authorization,
      config.bundleId,
      notification,
    ).catch((error) => ({ failed: true, reason: error?.message || 'APNs request failed' }))))
    const failures = results.filter((result) => result.failed)
    if (failures.length) {
      console.error('[APNs delivery failures]', failures.map(({ status, reason }) => ({ status, reason })))
    }
    return {
      invalidTokens: tokens.filter((_, index) => results[index].invalid),
      failedTokens: tokens.filter((_, index) => results[index].failed),
      failedCount: failures.length,
    }
  } finally {
    session.close()
  }
}

export async function sendApnsVoipNotifications(targets, incomingCall) {
  const normalized = (Array.isArray(targets) ? targets : [])
    .map((target) => typeof target === 'string' ? target : String(target?.token || ''))
    .filter(Boolean)
  if (!normalized.length) return { invalidTokens: [], failedCount: 0 }
  const config = getApnsConfig()
  const authorization = createProviderToken(config)
  const endpoint = config.environment === 'production'
    ? 'https://api.push.apple.com'
    : 'https://api.sandbox.push.apple.com'
  const session = connect(endpoint)
  session.on('error', (error) => console.error('[APNs VoIP connection error]', error?.message || error))
  try {
    const results = await Promise.all(normalized.map((token) => sendVoipOne(
      session,
      token,
      authorization,
      config.bundleId,
      incomingCall,
    )))
    const failures = results.filter((result) => result.failed)
    if (failures.length) {
      console.error('[APNs VoIP delivery failures]', failures.map(({ status, reason }) => ({ status, reason })))
    }
    return {
      invalidTokens: normalized.filter((_, index) => results[index].invalid),
      failedCount: failures.length,
    }
  } finally {
    session.close()
  }
}

export async function sendApnsBackgroundNotifications(tokens, data) {
  const normalized = (Array.isArray(tokens) ? tokens : []).map(String).filter(Boolean)
  if (!normalized.length) return { invalidTokens: [], failedCount: 0 }
  const config = getApnsConfig()
  const authorization = createProviderToken(config)
  const endpoint = config.environment === 'production'
    ? 'https://api.push.apple.com'
    : 'https://api.sandbox.push.apple.com'
  const session = connect(endpoint)
  session.on('error', (error) => console.error('[APNs background connection error]', error?.message || error))
  try {
    const results = await Promise.all(normalized.map((token) => sendBackgroundOne(
      session,
      token,
      authorization,
      config.bundleId,
      data,
    )))
    const failures = results.filter((result) => result.failed)
    if (failures.length) {
      console.error('[APNs background delivery failures]', failures.map(({ status, reason }) => ({ status, reason })))
    }
    return {
      invalidTokens: normalized.filter((_, index) => results[index].invalid),
      failedCount: failures.length,
    }
  } finally {
    session.close()
  }
}
