export const uploadedMediaIsReferenced = `
  EXISTS (SELECT 1 FROM users u WHERE u.avatar LIKE '%/' || media.filename)
  OR EXISTS (SELECT 1 FROM chats c WHERE c.avatar LIKE '%/' || media.filename)
  OR EXISTS (
    SELECT 1 FROM bubbles b
    WHERE b.expires_at > NOW()
      AND (b.icon_url LIKE '%/' || media.filename OR b.cover_url LIKE '%/' || media.filename)
  )
  OR EXISTS (
    SELECT 1 FROM bubble_posts bp
    WHERE bp.deleted_at IS NULL AND bp.expires_at > NOW()
      AND bp.attachments::text LIKE '%' || media.filename || '%'
  )
  OR EXISTS (
    SELECT 1 FROM bubble_post_replies reply
    JOIN bubble_posts bp ON bp.id = reply.post_id
    WHERE reply.deleted_at IS NULL AND bp.deleted_at IS NULL AND bp.expires_at > NOW()
      AND reply.attachment::text LIKE '%' || media.filename || '%'
  )
  OR EXISTS (
    SELECT 1 FROM group_change_requests change_request
    WHERE change_request.status = 'pending'
      AND change_request.payload::text LIKE '%' || media.filename || '%'
  )
  OR EXISTS (SELECT 1 FROM message_media_refs message_ref WHERE message_ref.filename = media.filename)
  OR EXISTS (
    SELECT 1 FROM pending_messages pending
    WHERE POSITION(media.filename IN COALESCE(pending.attachments::text, '') || COALESCE(pending.content_url, '')) > 0
  )
`;
