export const up = async (client) => {
  await client.query(`
    ALTER TABLE bubbles
      ADD COLUMN IF NOT EXISTS post_permission TEXT NOT NULL DEFAULT 'everyone';
    ALTER TABLE bubbles DROP CONSTRAINT IF EXISTS bubbles_post_permission_check;
    ALTER TABLE bubbles ADD CONSTRAINT bubbles_post_permission_check
      CHECK (post_permission IN ('owner_only', 'admins', 'everyone'));

    CREATE TABLE IF NOT EXISTS bubble_invitations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      bubble_id UUID NOT NULL REFERENCES bubbles(id) ON DELETE CASCADE,
      inviter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      invitee_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      responded_at TIMESTAMPTZ,
      CHECK (inviter_id <> invitee_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS bubble_invitations_pending_unique
      ON bubble_invitations (bubble_id, invitee_id) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS bubble_invitations_inbox_idx
      ON bubble_invitations (invitee_id, created_at DESC)
      WHERE status = 'pending';

    ALTER TABLE user_notifications
      ADD COLUMN IF NOT EXISTS invitation_id UUID REFERENCES bubble_invitations(id) ON DELETE SET NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS user_notifications_invitation_unique
      ON user_notifications (invitation_id) WHERE invitation_id IS NOT NULL;
  `);
};
