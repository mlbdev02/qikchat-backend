import { cert, getApps, initializeApp } from 'firebase-admin/app'
import { getMessaging } from 'firebase-admin/messaging'
import '../config/env.js'
import { sendApnsNotifications, sendApnsVoipNotifications, sendApnsBackgroundNotifications } from './apns.js'

let initialized = false
let warnedDisabled = false

function getServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON must contain valid JSON.')
  }
}

function fcmInit() {
  if (initialized || getApps().length) {
    initialized = true
    return true
  }
  const serviceAccount = getServiceAccount()
  if (!serviceAccount) {
    if (!warnedDisabled) console.warn('FCM is disabled because FIREBASE_SERVICE_ACCOUNT_JSON is not configured.')
    warnedDisabled = true
    return false
  }
  initializeApp({ credential: cert(serviceAccount) })
  initialized = true
  return true
}

async function sendFcmNotifications(tokens, notification) {
  if (!tokens.length) return { invalidTokens: [], failedCount: 0 }
  if (!fcmInit()) throw new Error('FCM is disabled because FIREBASE_SERVICE_ACCOUNT_JSON is not configured.')

  const invalidTokens = []
  const failedTokens = []
  let failedCount = 0
  for (let index = 0; index < tokens.length; index += 500) {
    const batch = tokens.slice(index, index + 500)
    const response = await getMessaging().sendEachForMulticast({
      notification: {
        title: notification.title,
        body: notification.body,
        ...(notification.imageUrl ? { imageUrl: notification.imageUrl } : {}),
      },
      data: notification.data,
      android: {
        priority: 'high',
        notification: {
          channelId: notification.channelId || 'messages',
          sound: notification.sound || 'default',
          ...(notification.collapseId ? { tag: notification.collapseId } : {}),
          ...(notification.imageUrl ? { imageUrl: notification.imageUrl } : {}),
        },
      },
      tokens: batch,
    })
    response.responses.forEach((result, batchIndex) => {
      if (result.success) return
      const code = result.error?.code
      if (['messaging/invalid-registration-token', 'messaging/registration-token-not-registered'].includes(code)) {
        invalidTokens.push(batch[batchIndex])
      } else {
        failedTokens.push(batch[batchIndex])
        failedCount += 1
      }
    })
  }
  return { invalidTokens, failedTokens, failedCount }
}

async function sendAndroidChatNotifications(tokens, data) {
  if (!tokens.length) return { invalidTokens: [], failedCount: 0 }
  if (!fcmInit()) throw new Error('FCM is disabled because FIREBASE_SERVICE_ACCOUNT_JSON is not configured.')

  const stringData = Object.fromEntries(Object.entries(data || {}).map(([key, value]) => [key, String(value ?? '')]))
  const invalidTokens = []
  const failedTokens = []
  let failedCount = 0
  for (let index = 0; index < tokens.length; index += 500) {
    const batch = tokens.slice(index, index + 500)
    const response = await getMessaging().sendEachForMulticast({
      data: stringData,
      android: {
        priority: 'high',
        ttl: 24 * 60 * 60 * 1000,
      },
      tokens: batch,
    })
    response.responses.forEach((result, batchIndex) => {
      if (result.success) return
      const code = result.error?.code
      if (['messaging/invalid-registration-token', 'messaging/registration-token-not-registered'].includes(code)) {
        invalidTokens.push(batch[batchIndex])
      } else {
        failedTokens.push(batch[batchIndex])
        failedCount += 1
      }
    })
  }
  return { invalidTokens, failedTokens, failedCount }
}

const normalizeTargets = (targets) => (Array.isArray(targets) ? targets : [])
  .map((target) => typeof target === 'string'
    ? { token: target, platform: 'android', deviceId: null, tokenKind: 'standard', callEnabled: false }
    : {
        token: String(target?.token || ''),
        platform: String(target?.platform || 'android').toLowerCase(),
        deviceId: target?.deviceId != null && Number.isSafeInteger(Number(target.deviceId))
          ? Number(target.deviceId)
          : null,
        tokenKind: target?.tokenKind === 'voip' ? 'voip' : 'standard',
        callEnabled: target?.callEnabled === true,
      })
  .filter((target) => target.token && ['android', 'ios'].includes(target.platform))

const sendProviderNotifications = async (label, targets, send, notification) => {
  if (!targets.length) return { invalidTokens: [], failedTokens: [], failedCount: 0 }
  try {
    return await send(targets.map(({ token }) => token), notification)
  } catch (error) {
    console.error(`[${label} push failed]`, error?.message || error)
    return {
      invalidTokens: [],
      failedTokens: targets.map(({ token }) => token),
      failedCount: targets.length,
    }
  }
}

async function sendNotification(targets, { title, body, data, channelId = 'messages', sound = 'default', backgroundSync = false }) {
  const normalized = normalizeTargets(targets)
  const androidTargets = normalized.filter((target) => target.platform === 'android')
  const iosTargets = normalized.filter((target) => target.platform === 'ios')
  const stringData = Object.fromEntries(Object.entries(data || {}).map(([key, value]) => [key, String(value ?? '')]))
  const imageUrl = typeof data?.avatarUrl === 'string' ? data.avatarUrl : ''
  const notification = {
    title,
    body,
    data: stringData,
    channelId,
    sound,
    backgroundSync,
    imageUrl,
    mutableContent: Boolean(imageUrl),
    collapseId: String(data?.notificationId || data?.requestId || data?.messageId || ''),
  }

  const [fcmResult, apnsResult] = await Promise.all([
    sendProviderNotifications('FCM', androidTargets, sendFcmNotifications, notification),
    sendProviderNotifications('APNs', iosTargets, sendApnsNotifications, notification),
  ])
  return {
    invalidTokens: [...fcmResult.invalidTokens, ...apnsResult.invalidTokens],
    failedTokens: [...(fcmResult.failedTokens || []), ...(apnsResult.failedTokens || [])],
    failedCount: fcmResult.failedCount + apnsResult.failedCount,
  }
}

export async function sendChatNotification(targets, event) {
  if (event?.type !== 'message') return { invalidTokens: [], failedCount: 0 }
  const showPreview = event.messagePreviewsEnabled === true
  const roomType = event.roomType === 'group' ? 'group' : 'private'
  const title = roomType === 'group'
    ? event.groupName || 'Group chat'
    : event.senderName || 'New message'
  const body = showPreview && typeof event.messagePreview === 'string' && event.messagePreview
    ? event.messagePreview
    : roomType === 'group' ? 'New message' : 'Sent you a message'
  const avatarUrl = typeof event.senderAvatar === 'string' ? event.senderAvatar : ''
  const data = {
    type: 'message',
    chatId: event.chatId,
    fromUser: event.fromUser,
    messageId: event.messageId,
    messageTimestamp: event.messageTimestamp || Date.now(),
    roomType,
    senderName: event.senderName || 'Someone',
    messagePreview: showPreview && typeof event.messagePreview === 'string' ? event.messagePreview : '',
    messagePreviewsEnabled: showPreview,
    ...(avatarUrl ? { avatarUrl } : {}),
    ...(showPreview && typeof event.groupAvatar === 'string' && event.groupAvatar ? { groupAvatar: event.groupAvatar } : {}),
    ...(roomType === 'group' && event.groupName ? { groupName: event.groupName } : {}),
    categoryId: 'qikchat_chat_message',
    backgroundSync: true,
  }
  const normalized = normalizeTargets(targets)
  const androidTargets = normalized.filter((target) => target.platform === 'android')
  const iosTargets = normalized.filter((target) => target.platform === 'ios')
  const [androidResult, iosResult] = await Promise.all([
    sendProviderNotifications('FCM chat', androidTargets, sendAndroidChatNotifications, data),
    sendProviderNotifications('APNs chat', iosTargets, sendApnsNotifications, {
      title,
      body,
      data: Object.fromEntries(Object.entries(data).map(([key, value]) => [key, String(value ?? '')])),
      channelId: 'messages',
      sound: 'default',
      backgroundSync: true,
      mutableContent: true,
      collapseId: String(event.messageId || ''),
    }),
  ])
  return {
    invalidTokens: [...androidResult.invalidTokens, ...iosResult.invalidTokens],
    failedTokens: [...(androidResult.failedTokens || []), ...(iosResult.failedTokens || [])],
    failedCount: androidResult.failedCount + iosResult.failedCount,
  }
}

export async function sendChatRequestNotification(targets, request) {
  return sendNotification(targets, {
    title: 'New chat request',
    body: `${request.senderName || 'Someone'} wants to start a chat with you.`,
    data: {
      type: 'chat_request',
      requestId: request.requestId,
      senderId: request.senderId,
    },
    channelId: 'messages',
  })
}

export async function sendCallNotification(targets, call) {
  const normalized = normalizeTargets(targets)
  const nativeTargets = normalized.filter((target) => target.callEnabled && (
    (target.platform === 'android' && target.tokenKind === 'standard')
    || (target.platform === 'ios' && target.tokenKind === 'voip')
  ))
  const nativeAndroid = nativeTargets.filter((target) => target.platform === 'android')
  const nativeIos = nativeTargets.filter((target) => target.platform === 'ios')
  const nativeIosDeviceIds = new Set(nativeIos.map(({ deviceId }) => deviceId).filter(Number.isSafeInteger))
  const legacyTargets = normalized.filter((target) => !target.callEnabled && !(
    target.platform === 'ios' && nativeIosDeviceIds.has(target.deviceId)
  ))
  const legacy = await sendNotification(legacyTargets, {
    title: call.kind === 'video' ? 'Incoming video call' : 'Incoming audio call',
    body: call.recipientName || 'Someone is calling you',
    data: {
      type: 'call',
      callId: call.callId,
      chatId: call.chatId,
      fromUser: call.fromUser,
      kind: call.kind,
      offer: JSON.stringify(call.offer || {}),
      recipientName: call.recipientName || '',
      ...(call.avatar ? { avatarUrl: String(call.avatar) } : {}),
    },
    channelId: 'calls',
  })

  const incomingCallBase = {
    eventId: call.eventId,
    serverCallId: call.callId,
    hasVideo: call.kind === 'video',
    startedAt: new Date(Number(call.startedAt) || Date.now()).toISOString(),
    caller: {
      id: String(call.fromUser || ''),
      displayName: String(call.callerName || call.recipientName || 'Someone'),
      ...(call.avatar ? { avatarUrl: String(call.avatar) } : {}),
    },
  }
  const nativeResults = await Promise.all([
    (async () => {
      if (!nativeAndroid.length) return { invalidTokens: [], failedCount: 0 }
      if (!fcmInit()) throw new Error('FCM is disabled because FIREBASE_SERVICE_ACCOUNT_JSON is not configured.')
      const response = await getMessaging().sendEachForMulticast({
        data: {
          messageType: 'incomingCall',
          incomingCall: JSON.stringify({
            ...incomingCallBase,
            metadata: {
              callId: String(call.callId),
              chatId: String(call.chatId || ''),
              fromUser: String(call.fromUser || ''),
              recipientUserId: String(call.toUser || ''),
              actionToken: String(call.actionToken || ''),
              kind: call.kind === 'video' ? 'video' : 'audio',
              ...(call.avatar ? { avatar: String(call.avatar) } : {}),
            },
          }),
        },
        android: { priority: 'high', ttl: 90 * 1000 },
        tokens: nativeAndroid.map(({ token }) => token),
      })
      const invalidTokens = []
      let failedCount = 0
      response.responses.forEach((result, index) => {
        if (result.success) return
        const code = result.error?.code
        if (['messaging/invalid-registration-token', 'messaging/registration-token-not-registered'].includes(code)) {
          invalidTokens.push(nativeAndroid[index].token)
        } else failedCount += 1
      })
      return { invalidTokens, failedCount }
    })(),
    nativeIos.length
      ? sendApnsVoipNotifications(nativeIos.map(({ token, deviceId }) => ({ token, deviceId })), {
          ...incomingCallBase,
          metadata: {
            callId: String(call.callId),
            chatId: String(call.chatId || ''),
            fromUser: String(call.fromUser || ''),
            recipientUserId: String(call.toUser || ''),
            actionToken: String(call.actionToken || ''),
            kind: call.kind === 'video' ? 'video' : 'audio',
            ...(call.avatar ? { avatar: String(call.avatar) } : {}),
          },
        })
      : Promise.resolve({ invalidTokens: [], failedCount: 0 }),
  ])
  return {
    invalidTokens: [...legacy.invalidTokens, ...nativeResults.flatMap(({ invalidTokens }) => invalidTokens)],
    failedCount: legacy.failedCount + nativeResults.reduce((total, result) => total + result.failedCount, 0),
  }
}

export async function sendNativeCallEndedNotification(targets, callEnded) {
  const normalized = normalizeTargets(targets)
  const androidTargets = normalized.filter((target) =>
    target.platform === 'android' && target.callEnabled && target.tokenKind === 'standard')
  const iosTargets = normalized.filter((target) => target.platform === 'ios' && target.tokenKind === 'standard')
  const results = await Promise.all([
    (async () => {
      if (!androidTargets.length) return { invalidTokens: [], failedCount: 0 }
      if (!fcmInit()) throw new Error('FCM is disabled because FIREBASE_SERVICE_ACCOUNT_JSON is not configured.')
      const response = await getMessaging().sendEachForMulticast({
        data: {
          messageType: 'callEnded',
          callEnded: JSON.stringify({
            eventId: callEnded.eventId,
            serverCallId: callEnded.callId,
            reason: callEnded.reason || 'remoteEnded',
          }),
        },
        android: { priority: 'high', ttl: 90 * 1000 },
        tokens: androidTargets.map(({ token }) => token),
      })
      const invalidTokens = []
      let failedCount = 0
      response.responses.forEach((result, index) => {
        if (result.success) return
        const code = result.error?.code
        if (['messaging/invalid-registration-token', 'messaging/registration-token-not-registered'].includes(code)) {
          invalidTokens.push(androidTargets[index].token)
        } else failedCount += 1
      })
      return { invalidTokens, failedCount }
    })(),
    iosTargets.length
      ? sendApnsBackgroundNotifications(iosTargets.map(({ token }) => token), {
          type: 'native_call_ended',
          eventId: String(callEnded.eventId),
          callId: String(callEnded.callId),
          chatId: String(callEnded.chatId || ''),
          fromUser: String(callEnded.fromUser || ''),
          callerName: String(callEnded.callerName || ''),
          avatar: String(callEnded.avatar || ''),
          kind: callEnded.kind === 'video' ? 'video' : 'audio',
          startedAt: String(Number(callEnded.startedAt) || Date.now()),
          reason: String(callEnded.reason || 'remoteEnded'),
        })
      : Promise.resolve({ invalidTokens: [], failedCount: 0 }),
  ])
  return {
    invalidTokens: results.flatMap(({ invalidTokens }) => invalidTokens),
    failedCount: results.reduce((total, result) => total + result.failedCount, 0),
  }
}

export async function sendBubbleActivityNotification(targets, activity) {
  const bubbleName = activity.bubbleName || 'Bubble'
  const activityCount = Math.max(1, Number(activity.activityCount) || 1)
  const activityCopy = activityCount === 1
    ? 'You have 1 new activity'
    : `You have ${activityCount} new activities`
  return sendNotification(targets, {
    title: bubbleName,
    body: `${activityCopy} in ${bubbleName}.`,
    data: {
      type: 'bubble_activity',
      notificationId: activity.notificationId,
      bubbleId: activity.bubbleId,
      postId: activity.postId,
    },
  })
}

export async function sendBubbleMentionNotification(targets, activity) {
  const bubbleName = activity.bubbleName || 'Bubble'
  const authorName = activity.authorName || 'Someone'
  return sendNotification(targets, {
    title: bubbleName,
    body: `${authorName} mentioned you in a ${activity.context || 'post'} in ${bubbleName}.`,
    data: {
      type: 'bubble_mention',
      notificationId: activity.notificationId,
      bubbleId: activity.bubbleId,
      postId: activity.postId,
      replyId: activity.replyId,
    },
  })
}

export async function sendBubbleCommentNotification(targets, activity) {
  const bubbleName = activity.bubbleName || 'Bubble'
  const authorName = activity.authorName || 'Someone'
  const body = activity.isReply
    ? `${authorName} replied to your comment in ${bubbleName}.`
    : `${authorName} commented on your post in ${bubbleName}.`
  return sendNotification(targets, {
    title: bubbleName,
    body,
    data: {
      type: 'bubble_comment',
      notificationId: activity.notificationId,
      bubbleId: activity.bubbleId,
      postId: activity.postId,
      replyId: activity.replyId,
    },
  })
}

export async function sendBubbleLikeNotification(targets, activity) {
  const bubbleName = activity.bubbleName || 'Bubble'
  const newLikeCount = Math.max(1, Number(activity.likeCount) || 0)
  return sendNotification(targets, {
    title: bubbleName,
    body: `You have ${newLikeCount} new ${newLikeCount === 1 ? 'like' : 'likes'} on your post in ${bubbleName}.`,
    data: {
      type: 'bubble_like',
      notificationId: activity.notificationId,
      bubbleId: activity.bubbleId,
      postId: activity.postId,
      likeCount: newLikeCount,
    },
  })
}

export async function sendBubbleReportNotification(targets, report) {
  return sendNotification(targets, {
    title: `New report in ${report.bubbleName}`,
    body: report.postCaption ? `Reported post: ${report.postCaption.slice(0, 100)}` : 'A bubble post was reported.',
    data: { type: 'bubble_report', bubbleId: report.bubbleId, postId: report.postId },
  })
}
