import { up as initialSchema } from './202611230001_initial_schema.js';
import { up as authSessions } from './202611230002_auth_sessions.js';
import { up as postProfilePrivacy } from './202611230003_post_profile_privacy.js';
import { up as userReports } from './202611230004_user_reports.js';
import { up as bubbleRepliesNotifications } from './202611230005_bubble_replies_notifications.js';
import { up as bubblePermissionsInvitations } from './202612010006_bubble_permissions_invitations.js';
import { up as bubbleReplyThreads } from './202612030007_bubble_reply_threads.js';
import { up as bubbleReplyLikes } from './202612030008_bubble_reply_likes.js';
import { up as bubbleReplyReactions } from './202612030009_bubble_reply_reactions.js';
import { up as followingListIndex } from './202612030010_following_list_index.js';
import { up as bubblePolls } from './202612030011_bubble_polls.js';
import { up as bubblePostHides } from './202612050012_bubble_post_hides.js';
import { up as bubbleUserSanctions } from './202612050013_bubble_user_sanctions.js';
import { up as reportWorkflow } from './202612060014_report_workflow.js';
import { up as reportChatContext } from './202612070015_report_chat_context.js';
import { up as chatMessageSnapshots } from './202612080016_chat_message_snapshots.js';
import { up as bubbleReportOutcomes } from './202612090017_bubble_report_outcomes.js';
import { up as pushDelivery } from './202612100018_push_delivery.js';
import { up as chatRequestExpiry } from './202612110019_chat_request_expiry.js';
import { up as appNews } from './202612110020_app_news.js';
import { up as appVersionSettings } from './202612110021_app_version_settings.js';
import { up as notificationReplyTargets } from './202612110022_notification_reply_targets.js';
import { up as groupJoinCodes } from './202612110023_group_join_codes.js';
import { up as bubbleLikePushes } from './202612110024_bubble_like_pushes.js';
import { up as nativeCallPush } from './202612210025_native_call_push.js';
import { up as groupJoinCodePolicy } from './202612230026_group_join_code_policy.js';
import { up as bubblePostExpiry } from './202612240027_bubble_post_expiry.js';
import { up as userFriends } from './202612250028_user_friends.js';
import { up as pushReliability } from './202612260029_push_reliability.js';
import { up as bubbleCommentNotificationHistory } from './202612260031_bubble_comment_notification_history.js';
import { up as bubbleActivityDigests } from './202612300032_bubble_activity_digests.js';

// These are the pre-deployment schema steps, kept in order so the baseline can
// build a fresh database and still skip steps already applied to local databases.
const preDeploymentSteps = [
  {
    version: '202611230001',
    name: 'initial_schema',
    up: initialSchema,
  },
  {
    version: '202611230002',
    name: 'auth_sessions',
    up: authSessions,
  },
  {
    version: '202611230003',
    name: 'post_profile_privacy',
    up: postProfilePrivacy,
  },
  {
    version: '202611230004',
    name: 'user_reports',
    up: userReports,
  },
  {
    version: '202611230005',
    name: 'bubble_replies_notifications',
    up: bubbleRepliesNotifications,
  },
  {
    version: '202612010006',
    name: 'bubble_permissions_invitations',
    up: bubblePermissionsInvitations,
  },
  {
    version: '202612030007',
    name: 'bubble_reply_threads',
    up: bubbleReplyThreads,
  },
  {
    version: '202612030008',
    name: 'bubble_reply_likes',
    up: bubbleReplyLikes,
  },
  {
    version: '202612030009',
    name: 'bubble_reply_reactions',
    up: bubbleReplyReactions,
  },
  {
    version: '202612030010',
    name: 'following_list_index',
    up: followingListIndex,
  },
  {
    version: '202612030011',
    name: 'bubble_polls',
    up: bubblePolls,
  },
  {
    version: '202612050012',
    name: 'bubble_post_hides',
    up: bubblePostHides,
  },
  {
    version: '202612050013',
    name: 'bubble_user_sanctions',
    up: bubbleUserSanctions,
  },
  {
    version: '202612060014',
    name: 'report_workflow',
    up: reportWorkflow,
  },
  {
    version: '202612070015',
    name: 'report_chat_context',
    up: reportChatContext,
  },
  {
    version: '202612080016',
    name: 'chat_message_snapshots',
    up: chatMessageSnapshots,
  },
  {
    version: '202612090017',
    name: 'bubble_report_outcomes',
    up: bubbleReportOutcomes,
  },
  {
    version: '202612100018',
    name: 'push_delivery',
    up: pushDelivery,
  },
  {
    version: '202612110019',
    name: 'chat_request_expiry',
    up: chatRequestExpiry,
  },
  {
    version: '202612110020',
    name: 'app_news',
    up: appNews,
  },
  {
    version: '202612110021',
    name: 'app_version_settings',
    up: appVersionSettings,
  },
  {
    version: '202612110022',
    name: 'notification_reply_targets',
    up: notificationReplyTargets,
  },
  {
    version: '202612110023',
    name: 'group_join_codes',
    up: groupJoinCodes,
  },
  {
    version: '202612110024',
    name: 'bubble_like_pushes',
    up: bubbleLikePushes,
  },
  {
    version: '202612210025',
    name: 'native_call_push',
    up: nativeCallPush,
  },
  {
    version: '202612230026',
    name: 'group_join_code_policy',
    up: groupJoinCodePolicy,
  },
  {
    version: '202612240027',
    name: 'bubble_post_expiry',
    up: bubblePostExpiry,
  },
  {
    version: '202612250028',
    name: 'user_friends',
    up: userFriends,
  },
  {
    version: '202612260029',
    name: 'push_reliability',
    up: pushReliability,
  },
];

async function applyPreDeploymentBaseline(client) {
  const { rows } = await client.query('SELECT version FROM schema_migrations');
  const appliedVersions = new Set(rows.map(({ version }) => String(version)));

  for (const step of preDeploymentSteps) {
    if (appliedVersions.has(step.version)) continue;
    await step.up(client);
    appliedVersions.add(step.version);
  }
}

// Render's new production database records this whole pre-launch schema as one
// baseline. Future schema changes should be added as new entries after it.
export const migrations = [
  {
    version: '202612260030',
    name: 'pre_deployment_baseline',
    up: applyPreDeploymentBaseline,
  },
  {
    version: '202612260031',
    name: 'bubble_comment_notification_history',
    up: bubbleCommentNotificationHistory,
  },
  {
    version: '202612300032',
    name: 'bubble_activity_digests',
    up: bubbleActivityDigests,
  },
];

export async function assertMigrationsApplied(client) {
  let result;
  try {
    result = await client.query('SELECT version FROM schema_migrations');
  } catch (error) {
    if (error?.code === '42P01') {
      throw new Error('Database migrations have not been run. Run `npm run db:migrate` from the backend directory.');
    }
    throw error;
  }

  const appliedVersions = new Set(result.rows.map(({ version }) => String(version)));
  const pending = migrations.filter(({ version }) => !appliedVersions.has(version));
  if (pending.length) {
    throw new Error(
      `Database migrations are pending (${pending.map(({ version }) => version).join(', ')}). `
      + 'Run `npm run db:migrate` from the backend directory before starting the server.',
    );
  }
}
