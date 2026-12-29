import { Router } from "express";
import { timingSafeEqual } from "node:crypto";
import { pool } from "../db/db.js";
import { deleteStoredMediaBatch } from "../services/mediaStorage.js";
import { uploadedMediaIsReferenced } from "../services/mediaReferences.js";
import VerifToken from "../security/VerifJwt.js";

const router = Router();
const requireAdminSecret = (req, res, next) => {
  const expectedSecret = process.env.ADMIN_REPORT_SECRET?.trim() || "";
  if (!expectedSecret)
    return res
      .status(503)
      .json({
        ok: false,
        msg: "Developer reports access is not configured. Set ADMIN_REPORT_SECRET on the server.",
      });
  const expected = Buffer.from(expectedSecret, "utf8");
  if (expected.length < 32)
    return res.status(503).json({
      ok: false,
      msg: "ADMIN_REPORT_SECRET must contain at least 32 bytes. Use a randomly generated secret.",
    });
  const provided = Buffer.from(String(req.get("x-admin-secret") || "").trim(), "utf8");
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided))
    return res
      .status(401)
      .json({ ok: false, msg: "A valid developer admin secret is required." });
  return next();
};
const reportTypes = new Set(["account", "chat", "bubble", "post"]);
const reportStatus = new Set(["open", "reviewing", "resolved", "dismissed"]);
const suspensionHoursAllowed = new Set([1, 24, 72, 168, 720]);
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const reportIdIsValid = (id) => uuidPattern.test(String(id || ""));

const normalizeNewsText = (value, field, maxLength, required = false) => {
  if (typeof value !== "string") {
    if (!required && value == null) return "";
    throw new Error(`${field} must be text.`);
  }
  const text = value.trim();
  if (required && !text) throw new Error(`${field} is required.`);
  if (text.length > maxLength) throw new Error(`${field} must be at most ${maxLength} characters.`);
  return text;
};

const normalizeNewsList = (value, field) => {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 12) throw new Error(`${field} must be a list of at most 12 items.`);
  return value.map((item, index) => normalizeNewsText(item, `${field} item ${index + 1}`, 240))
    .filter(Boolean);
};

const normalizeNewsData = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("News content must be an object.");
  }
  const title = normalizeNewsText(value.title, "Title", 120, true);
  const body = normalizeNewsText(value.body, "Body", 3000);
  const list = normalizeNewsList(value.list, "List");
  if (value.sectionList != null && (!Array.isArray(value.sectionList) || value.sectionList.length > 8)) {
    throw new Error("Sections must be a list of at most 8 items.");
  }
  const sectionList = (value.sectionList || []).map((section, index) => {
    if (!section || typeof section !== "object" || Array.isArray(section)) {
      throw new Error(`Section ${index + 1} must be an object.`);
    }
    return {
      title: normalizeNewsText(section.title, `Section ${index + 1} title`, 100, true),
      body: normalizeNewsText(section.body, `Section ${index + 1} body`, 1200),
      list: normalizeNewsList(section.list, `Section ${index + 1} list`),
    };
  });
  const mainButtonLabel = normalizeNewsText(value.mainButtonLabel, "Main button label", 48) || "Got it";
  const action = value.onMainPress;
  if (!action || typeof action !== "object" || Array.isArray(action)) {
    throw new Error("Choose a main button action.");
  }
  let onMainPress;
  if (action.type === "dismiss") {
    onMainPress = { type: "dismiss" };
  } else if (action.type === "open_url") {
    let url;
    try {
      url = new URL(normalizeNewsText(action.url, "Main button URL", 2048, true));
    } catch {
      throw new Error("Enter a valid HTTPS URL for the main button.");
    }
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new Error("The main button URL must use HTTPS.");
    }
    onMainPress = { type: "open_url", url: url.href };
  } else {
    throw new Error("Choose either dismiss or open_url for the main button action.");
  }
  return { title, body, list, sectionList, mainButtonLabel, onMainPress };
};

const normalizeAppVersionSettings = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("App version settings must be an object.");
  }
  const latestVersion = normalizeNewsText(value.latestVersion, "Latest version", 32);
  if (!latestVersion) return null;
  if (!/^\d+\.\d+\.\d+$/.test(latestVersion)) {
    throw new Error("Latest version must use the format 1.2.3.");
  }
  const updateMessage = normalizeNewsText(value.updateMessage, "Update message", 500);
  let updateUrl;
  try {
    updateUrl = new URL(normalizeNewsText(value.updateUrl, "Update URL", 2048, true));
  } catch {
    throw new Error("Enter a valid HTTPS update URL.");
  }
  if (updateUrl.protocol !== "https:" || updateUrl.username || updateUrl.password) {
    throw new Error("The update URL must use HTTPS.");
  }
  return { latestVersion, updateUrl: updateUrl.href, updateMessage };
};

const appVersionSettingsFromRow = (row) => row ? ({
  latestVersion: row.latest_version,
  updateUrl: row.update_url,
  updateMessage: row.update_message,
  updatedAt: row.updated_at,
}) : null;

router.get("/api/app-version", VerifToken, async (_req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    const { rows } = await pool.query(
      "SELECT latest_version, update_url, update_message, updated_at FROM app_version_settings WHERE id = 1",
    );
    return res.json({ ok: true, data: appVersionSettingsFromRow(rows[0]) });
  } catch (error) {
    console.error("[app version fetch error]", error?.message || error);
    return res.status(500).json({ ok: false, msg: "Could not load app version settings." });
  }
});

router.get("/api/admin/app-version", requireAdminSecret, async (_req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT latest_version, update_url, update_message, updated_at FROM app_version_settings WHERE id = 1",
    );
    return res.json({ ok: true, data: appVersionSettingsFromRow(rows[0]) });
  } catch (error) {
    console.error("[admin app version fetch error]", error?.message || error);
    return res.status(500).json({ ok: false, msg: "Could not load app version settings." });
  }
});

router.put("/api/admin/app-version", requireAdminSecret, async (req, res) => {
  let settings;
  try {
    settings = normalizeAppVersionSettings(req.body);
  } catch (error) {
    return res.status(400).json({ ok: false, msg: error.message });
  }
  try {
    if (!settings) {
      await pool.query("DELETE FROM app_version_settings WHERE id = 1");
      return res.json({ ok: true, data: null });
    }
    const { rows } = await pool.query(`
      INSERT INTO app_version_settings (id, latest_version, update_url, update_message)
      VALUES (1, $1, $2, $3)
      ON CONFLICT (id) DO UPDATE
      SET latest_version = EXCLUDED.latest_version,
          update_url = EXCLUDED.update_url,
          update_message = EXCLUDED.update_message,
          updated_at = NOW()
      RETURNING latest_version, update_url, update_message, updated_at
    `, [settings.latestVersion, settings.updateUrl, settings.updateMessage]);
    return res.json({ ok: true, data: appVersionSettingsFromRow(rows[0]) });
  } catch (error) {
    console.error("[admin app version save error]", error?.message || error);
    return res.status(500).json({ ok: false, msg: "Could not save app version settings." });
  }
});

router.get("/api/app-news", VerifToken, async (_req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    const { rows } = await pool.query(
      "SELECT news_data FROM app_news WHERE id = 1 AND published = TRUE",
    );
    return res.json({ ok: true, data: rows[0]?.news_data || null });
  } catch (error) {
    console.error("[app news fetch error]", error?.message || error);
    return res.status(500).json({ ok: false, msg: "Could not load app news." });
  }
});

router.get("/api/admin/app-news", requireAdminSecret, async (_req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT news_data, published, updated_at FROM app_news WHERE id = 1",
    );
    const row = rows[0];
    return res.json({
      ok: true,
      data: row ? { news: row.news_data, published: row.published, updatedAt: row.updated_at } : null,
    });
  } catch (error) {
    console.error("[admin app news fetch error]", error?.message || error);
    return res.status(500).json({ ok: false, msg: "Could not load app news settings." });
  }
});

router.put("/api/admin/app-news", requireAdminSecret, async (req, res) => {
  const published = req.body?.published;
  if (typeof published !== "boolean") {
    return res.status(400).json({ ok: false, msg: "Choose whether the news should be published." });
  }
  let newsData;
  try {
    newsData = normalizeNewsData(req.body?.news);
  } catch (error) {
    return res.status(400).json({ ok: false, msg: error.message });
  }
  try {
    const { rows } = await pool.query(`
      INSERT INTO app_news (id, news_data, published)
      VALUES (1, $1::jsonb, $2)
      ON CONFLICT (id) DO UPDATE
      SET news_data = EXCLUDED.news_data, published = EXCLUDED.published, updated_at = NOW()
      RETURNING news_data, published, updated_at
    `, [JSON.stringify(newsData), published]);
    const row = rows[0];
    return res.json({
      ok: true,
      data: { news: row.news_data, published: row.published, updatedAt: row.updated_at },
    });
  } catch (error) {
    console.error("[admin app news save error]", error?.message || error);
    return res.status(500).json({ ok: false, msg: "Could not save app news." });
  }
});

router.delete("/api/admin/app-news", requireAdminSecret, async (_req, res) => {
  try {
    const result = await pool.query(
      "DELETE FROM app_news WHERE id = 1 RETURNING id",
    );
    return res.json({ ok: true, deleted: result.rowCount > 0 });
  } catch (error) {
    console.error("[admin app news delete error]", error?.message || error);
    return res.status(500).json({ ok: false, msg: "Could not remove app news." });
  }
});

router.get(
  "/api/admin/reports",
  requireAdminSecret,
  async (req, res) => {
    try {
      const status =
        typeof req.query.status === "string" &&
        reportStatus.has(req.query.status)
          ? req.query.status
          : "all";
      const type =
        typeof req.query.type === "string" && reportTypes.has(req.query.type)
          ? req.query.type
          : "all";
      const search =
        typeof req.query.search === "string"
          ? req.query.search.trim().slice(0, 200)
          : "";
      const { rows } = await pool.query(
        `
      SELECT * FROM (
        SELECT 'account'::text AS report_type, r.id, r.reason, r.status, r.created_at,
          reporter.id AS reporter_id, reporter.name AS reporter_name, reporter.qiktag AS reporter_qiktag,
          target.id AS target_user_id, target.name AS target_name, target.qiktag AS target_qiktag,
          target.avatar AS target_avatar, NULL::uuid AS bubble_id, NULL::text AS bubble_name,
          NULL::uuid AS post_id, NULL::text AS post_caption, NULL::jsonb AS post_attachments,
          r.chat_id::text AS chat_id, NULL::jsonb AS message_ids, r.review_note, r.reviewed_at
        FROM user_reports r
        JOIN users reporter ON reporter.id = r.reporter_id
        JOIN users target ON target.id = r.reported_user_id
        UNION ALL
        SELECT 'post'::text, r.id, r.reason, r.status, r.created_at,
          reporter.id, reporter.name, reporter.qiktag, author.id, author.name, author.qiktag,
          author.avatar, b.id, b.name, post.id, COALESCE(post.caption, post.poll_data->>'question', ''),
          post.attachments, NULL::text, NULL::jsonb, r.review_note, r.reviewed_at
        FROM bubble_post_reports r
        JOIN users reporter ON reporter.id = r.reporter_id
        JOIN bubble_posts post ON post.id = r.post_id
        JOIN users author ON author.id = post.author_id
        JOIN bubbles b ON b.id = r.bubble_id
        UNION ALL
        SELECT 'bubble'::text, r.id, r.reason, r.status, r.created_at,
          reporter.id, reporter.name, reporter.qiktag, owner.id, owner.name, owner.qiktag,
          owner.avatar, b.id, b.name, NULL::uuid, NULL::text, NULL::jsonb, NULL::text, NULL::jsonb,
          r.review_note, r.reviewed_at
        FROM bubble_reports r
        JOIN users reporter ON reporter.id = r.reporter_id
        JOIN bubbles b ON b.id = r.bubble_id
        JOIN users owner ON owner.id = b.owner_id
        UNION ALL
        SELECT 'chat'::text, r.id,
          CASE WHEN r.message_snapshot IS NOT NULL THEN 'Reported message' ELSE 'Reported chat activity' END,
          r.status, r.created_at,
          reporter.id, reporter.name, reporter.qiktag, target.id, target.name, target.qiktag,
          target.avatar, NULL::uuid, NULL::text, NULL::uuid, NULL::text, NULL::jsonb,
          r.chat_id::text, r.message_ids, r.review_note, r.reviewed_at
        FROM abuse_reports r
        JOIN users reporter ON reporter.id = r.reporter_id
        LEFT JOIN users target ON target.id = r.reported_user_id
      ) reports
      WHERE ($1 = 'all' OR ($1 = 'resolved' AND status IN ('resolved', 'dismissed')) OR status = $1)
        AND ($2 = 'all' OR report_type = $2)
        AND ($3 = '' OR concat_ws(' ', id, reason, reporter_name, reporter_qiktag, target_name, target_qiktag, bubble_name, post_caption, report_type) ILIKE '%' || $3 || '%')
      ORDER BY created_at DESC
      LIMIT 500
    `,
        [status, type, search],
      );
      const { rows: counts } = await pool.query(`
      SELECT report_type, status, COUNT(*)::int AS count FROM (
        SELECT 'account'::text AS report_type, status FROM user_reports
        UNION ALL SELECT 'post', status FROM bubble_post_reports
        UNION ALL SELECT 'bubble', status FROM bubble_reports
        UNION ALL SELECT 'chat', status FROM abuse_reports
      ) all_reports GROUP BY report_type, status
    `);
      return res.json({ ok: true, reports: rows, counts });
    } catch (error) {
      console.error("[admin reports list error]", error?.message || error);
      return res
        .status(500)
        .json({ ok: false, msg: "Could not load reports." });
    }
  },
);

router.get(
  "/api/admin/reports/:reportType/:reportId/users/:userId/posts",
  requireAdminSecret,
  async (req, res) => {
    const { reportType, reportId, userId } = req.params;
    const beforeAt = typeof req.query.beforeAt === "string" ? req.query.beforeAt : "";
    const beforeId = typeof req.query.beforeId === "string" ? req.query.beforeId : "";
    const cursorDate = beforeAt ? new Date(beforeAt) : null;
    if (
      !reportTypes.has(reportType) ||
      !reportIdIsValid(reportId) ||
      !reportIdIsValid(userId) ||
      (Boolean(beforeAt) !== Boolean(beforeId)) ||
      (beforeAt && (!cursorDate || Number.isNaN(cursorDate.getTime()) || !reportIdIsValid(beforeId)))
    ) {
      return res.status(400).json({ ok: false, msg: "Invalid report activity request." });
    }

    const reportQueries = {
      account: `
        SELECT reporter_id, reported_user_id AS target_user_id
        FROM user_reports WHERE id = $1
      `,
      chat: `
        SELECT reporter_id, reported_user_id AS target_user_id
        FROM abuse_reports WHERE id = $1
      `,
      bubble: `
        SELECT r.reporter_id, b.owner_id AS target_user_id
        FROM bubble_reports r JOIN bubbles b ON b.id = r.bubble_id
        WHERE r.id = $1
      `,
      post: `
        SELECT r.reporter_id, post.author_id AS target_user_id
        FROM bubble_post_reports r JOIN bubble_posts post ON post.id = r.post_id
        WHERE r.id = $1
      `,
    };

    try {
      const { rows: reports } = await pool.query(reportQueries[reportType], [reportId]);
      const report = reports[0];
      if (!report) return res.status(404).json({ ok: false, msg: "Report not found." });
      if (![report.reporter_id, report.target_user_id].some((id) => String(id || "") === userId)) {
        return res.status(404).json({ ok: false, msg: "User is not involved in this report." });
      }

      const { rows } = await pool.query(`
        SELECT
          post.id, post.bubble_id, post.author_id, post.post_type AS type,
          post.caption, post.poll_data, post.location, post.attachments,
          post.created_at, post.expires_at, post.deleted_at,
          bubble.name AS bubble_name, bubble.visibility AS bubble_visibility
        FROM bubble_posts post
        JOIN bubbles bubble ON bubble.id = post.bubble_id
        WHERE post.author_id = $1
          AND ($2::timestamptz IS NULL OR (post.created_at, post.id) < ($2::timestamptz, $3::uuid))
        ORDER BY post.created_at DESC, post.id DESC
        LIMIT 21
      `, [userId, cursorDate, beforeId || null]);
      const posts = rows.slice(0, 20);
      const lastPost = posts[posts.length - 1];
      return res.json({
        ok: true,
        posts,
        nextCursor: rows.length > 20 && lastPost
          ? { beforeAt: lastPost.created_at, beforeId: lastPost.id }
          : null,
      });
    } catch (error) {
      console.error("[admin report user activity error]", error?.message || error);
      return res.status(500).json({ ok: false, msg: "Could not load this user's posts." });
    }
  },
);

router.get(
  "/api/admin/reports/:reportType/:reportId/details",
  requireAdminSecret,
  async (req, res) => {
    const { reportType, reportId } = req.params;
    if (!reportTypes.has(reportType) || !reportIdIsValid(reportId)) {
      return res.status(400).json({ ok: false, msg: "Invalid report." });
    }

    const queries = {
      account: `
        SELECT jsonb_build_object(
          'id', r.id, 'report_type', 'account', 'reason', r.reason, 'status', r.status,
          'created_at', r.created_at, 'review_note', r.review_note,
          'reporter', jsonb_build_object(
            'id', reporter.id, 'name', reporter.name, 'qiktag', reporter.qiktag,
            'avatar', reporter.avatar, 'joined_at', reporter.joined_at,
            'bio', reporter.intro, 'profile_status', reporter.profile_status,
            'birthdate', reporter.birthdate, 'tags', reporter.tags,
            'account_status', reporter.acc_status, 'disabled_until', reporter.disabled_until,
            'is_pro', reporter.is_pro
          ),
          'target', jsonb_build_object(
            'id', target.id, 'name', target.name, 'qiktag', target.qiktag,
            'avatar', target.avatar, 'joined_at', target.joined_at,
            'bio', target.intro, 'profile_status', target.profile_status,
            'birthdate', target.birthdate, 'tags', target.tags,
            'account_status', target.acc_status, 'disabled_until', target.disabled_until,
            'is_pro', target.is_pro
          ),
          'chat', CASE WHEN c.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', c.id, 'type', c.type, 'name', c.name, 'avatar', c.avatar,
            'created_at', c.created_at, 'destructed_at', c.destructed_at,
            'participant_count', (
              SELECT COUNT(*)::int FROM chat_members WHERE chat_id = c.id
            ),
            'participants', (
              SELECT COALESCE(jsonb_agg(
                jsonb_build_object(
                  'id', u.id, 'name', u.name, 'qiktag', u.qiktag, 'avatar', u.avatar,
                  'bio', u.intro, 'profile_status', u.profile_status,
                  'birthdate', u.birthdate, 'tags', u.tags,
                  'role', members.role, 'nickname', members.nickname, 'joined_at', members.joined_at
                ) ORDER BY members.joined_at, members.user_id
              ), '[]'::jsonb)
              FROM LATERAL (
                SELECT user_id, role, nickname, joined_at
                FROM chat_members
                WHERE chat_id = c.id
                ORDER BY joined_at, user_id
                LIMIT 50
              ) members
              JOIN users u ON u.id = members.user_id
            )
          ) END
        ) AS report
        FROM user_reports r
        JOIN users reporter ON reporter.id = r.reporter_id
        JOIN users target ON target.id = r.reported_user_id
        LEFT JOIN chats c ON c.id = r.chat_id
        WHERE r.id = $1
      `,
      post: `
        SELECT jsonb_build_object(
          'id', r.id, 'report_type', 'post', 'reason', r.reason, 'status', r.status,
          'created_at', r.created_at, 'review_note', r.review_note,
          'reporter', jsonb_build_object(
            'id', reporter.id, 'name', reporter.name, 'qiktag', reporter.qiktag,
            'avatar', reporter.avatar, 'joined_at', reporter.joined_at,
            'bio', reporter.intro, 'profile_status', reporter.profile_status,
            'birthdate', reporter.birthdate, 'tags', reporter.tags,
            'account_status', reporter.acc_status, 'disabled_until', reporter.disabled_until,
            'is_pro', reporter.is_pro
          ),
          'target', jsonb_build_object(
            'id', author.id, 'name', author.name, 'qiktag', author.qiktag,
            'avatar', author.avatar, 'joined_at', author.joined_at,
            'bio', author.intro, 'profile_status', author.profile_status,
            'birthdate', author.birthdate, 'tags', author.tags,
            'account_status', author.acc_status, 'disabled_until', author.disabled_until,
            'is_pro', author.is_pro
          ),
          'bubble', jsonb_build_object(
            'id', b.id, 'name', b.name, 'description', b.description,
            'visibility', b.visibility, 'tags', b.tags, 'icon_url', b.icon_url,
            'cover_url', b.cover_url, 'created_at', b.created_at, 'expires_at', b.expires_at,
            'member_count', (SELECT COUNT(*)::int FROM bubble_members WHERE bubble_id = b.id),
            'post_count', (
              SELECT COUNT(*)::int FROM bubble_posts
              WHERE bubble_id = b.id AND deleted_at IS NULL AND expires_at > NOW()
            ),
            'owner', jsonb_build_object(
              'id', owner.id, 'name', owner.name, 'qiktag', owner.qiktag, 'avatar', owner.avatar,
              'bio', owner.intro, 'profile_status', owner.profile_status,
              'birthdate', owner.birthdate, 'tags', owner.tags,
              'joined_at', owner.joined_at, 'account_status', owner.acc_status,
              'disabled_until', owner.disabled_until, 'is_pro', owner.is_pro
            )
          ),
          'post', jsonb_build_object(
            'id', post.id, 'type', post.post_type, 'caption', post.caption,
            'poll_data', post.poll_data, 'location', post.location, 'attachments', post.attachments,
            'created_at', post.created_at, 'expires_at', post.expires_at,
            'deleted_at', post.deleted_at,
            'reaction_count', (SELECT COUNT(*)::int FROM bubble_post_reactions WHERE post_id = post.id),
            'reply_count', (
              SELECT COUNT(*)::int FROM bubble_post_replies
              WHERE post_id = post.id AND deleted_at IS NULL
            )
          )
        ) AS report
        FROM bubble_post_reports r
        JOIN users reporter ON reporter.id = r.reporter_id
        JOIN bubble_posts post ON post.id = r.post_id
        JOIN users author ON author.id = post.author_id
        JOIN bubbles b ON b.id = r.bubble_id
        JOIN users owner ON owner.id = b.owner_id
        WHERE r.id = $1
      `,
      bubble: `
        SELECT jsonb_build_object(
          'id', r.id, 'report_type', 'bubble', 'reason', r.reason, 'status', r.status,
          'created_at', r.created_at, 'review_note', r.review_note,
          'reporter', jsonb_build_object(
            'id', reporter.id, 'name', reporter.name, 'qiktag', reporter.qiktag,
            'avatar', reporter.avatar, 'joined_at', reporter.joined_at,
            'bio', reporter.intro, 'profile_status', reporter.profile_status,
            'birthdate', reporter.birthdate, 'tags', reporter.tags,
            'account_status', reporter.acc_status, 'disabled_until', reporter.disabled_until,
            'is_pro', reporter.is_pro
          ),
          'target', jsonb_build_object(
            'id', owner.id, 'name', owner.name, 'qiktag', owner.qiktag,
            'avatar', owner.avatar, 'joined_at', owner.joined_at,
            'bio', owner.intro, 'profile_status', owner.profile_status,
            'birthdate', owner.birthdate, 'tags', owner.tags,
            'account_status', owner.acc_status, 'disabled_until', owner.disabled_until,
            'is_pro', owner.is_pro
          ),
          'bubble', jsonb_build_object(
            'id', b.id, 'name', b.name, 'description', b.description,
            'visibility', b.visibility, 'tags', b.tags, 'icon_url', b.icon_url,
            'cover_url', b.cover_url, 'created_at', b.created_at, 'expires_at', b.expires_at,
            'member_count', (SELECT COUNT(*)::int FROM bubble_members WHERE bubble_id = b.id),
            'post_count', (
              SELECT COUNT(*)::int FROM bubble_posts
              WHERE bubble_id = b.id AND deleted_at IS NULL AND expires_at > NOW()
            )
          )
        ) AS report
        FROM bubble_reports r
        JOIN users reporter ON reporter.id = r.reporter_id
        JOIN bubbles b ON b.id = r.bubble_id
        JOIN users owner ON owner.id = b.owner_id
        WHERE r.id = $1
      `,
      chat: `
        SELECT jsonb_build_object(
          'id', r.id, 'report_type', 'chat',
          'reason', CASE WHEN r.message_snapshot IS NOT NULL THEN 'Reported message' ELSE 'Reported chat activity' END,
          'status', r.status, 'created_at', r.created_at, 'review_note', r.review_note,
          'reporter', jsonb_build_object(
            'id', reporter.id, 'name', reporter.name, 'qiktag', reporter.qiktag,
            'avatar', reporter.avatar, 'joined_at', reporter.joined_at,
            'bio', reporter.intro, 'profile_status', reporter.profile_status,
            'birthdate', reporter.birthdate, 'tags', reporter.tags,
            'account_status', reporter.acc_status, 'disabled_until', reporter.disabled_until,
            'is_pro', reporter.is_pro
          ),
          'target', CASE WHEN target.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', target.id, 'name', target.name, 'qiktag', target.qiktag,
            'avatar', target.avatar, 'joined_at', target.joined_at,
            'bio', target.intro, 'profile_status', target.profile_status,
            'birthdate', target.birthdate, 'tags', target.tags,
            'account_status', target.acc_status, 'disabled_until', target.disabled_until,
            'is_pro', target.is_pro
          ) END,
          'chat', CASE WHEN c.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', c.id, 'type', c.type, 'name', c.name, 'avatar', c.avatar,
            'created_at', c.created_at, 'destructed_at', c.destructed_at,
            'participant_count', (
              SELECT COUNT(*)::int FROM chat_members WHERE chat_id = c.id
            ),
            'participants', (
              SELECT COALESCE(jsonb_agg(
                jsonb_build_object(
                  'id', u.id, 'name', u.name, 'qiktag', u.qiktag, 'avatar', u.avatar,
                  'bio', u.intro, 'profile_status', u.profile_status,
                  'birthdate', u.birthdate, 'tags', u.tags,
                  'role', members.role, 'nickname', members.nickname, 'joined_at', members.joined_at
                ) ORDER BY members.joined_at, members.user_id
              ), '[]'::jsonb)
              FROM LATERAL (
                SELECT user_id, role, nickname, joined_at
                FROM chat_members
                WHERE chat_id = c.id
                ORDER BY joined_at, user_id
                LIMIT 50
              ) members
              JOIN users u ON u.id = members.user_id
            )
          ) END,
          'message_ids', r.message_ids,
          'reported_message', r.message_snapshot,
          'messages', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
              'id', message.id, 'content', message.content, 'type', message.type,
              'content_url', message.content_url, 'voice_data', message.voice_data,
              'attachments', message.attachments, 'reply_to', message.reply_to,
              'sender_id', message.sender_id, 'sender_name', sender.name,
              'sender_qiktag', sender.qiktag, 'created_at', message.created_at,
              'disappearing_millisecs', message.disappearing_millisecs
            ) ORDER BY message.message_order)
            FROM (
              SELECT DISTINCT ON (pm.id)
                pm.id, pm.content, pm.type, pm.content_url, pm.voice_data,
                pm.attachments, pm.reply_to, pm.sender_id, pm.created_at,
                pm.disappearing_millisecs, ids.ordinality AS message_order
              FROM LATERAL jsonb_array_elements_text(
                CASE WHEN jsonb_typeof(r.message_ids) = 'array'
                  THEN r.message_ids ELSE '[]'::jsonb END
              ) WITH ORDINALITY AS ids(message_id, ordinality)
              JOIN pending_messages pm
                ON pm.id = ids.message_id AND pm.chat_id = c.id::text
              WHERE pm.sender_id = r.reporter_id::text OR pm.toUser = r.reporter_id::text
              ORDER BY pm.id, (pm.content = 'Whisper message'), pm.queued_at DESC,
                pm.recipient_device_id
            ) message
            LEFT JOIN users sender ON sender.id::text = message.sender_id
          ), '[]'::jsonb),
          'evidence_payload', NULLIF(r.encrypted_evidence, '')
        ) AS report
        FROM abuse_reports r
        JOIN users reporter ON reporter.id = r.reporter_id
        LEFT JOIN users target ON target.id = r.reported_user_id
        LEFT JOIN chats c ON c.id = r.chat_id
        WHERE r.id = $1
      `,
    };

    try {
      const { rows } = await pool.query(queries[reportType], [reportId]);
      if (!rows.length) {
        return res.status(404).json({ ok: false, msg: "Report not found." });
      }
      return res.json({ ok: true, report: rows[0].report });
    } catch (error) {
      console.error("[admin report details error]", error?.message || error);
      return res
        .status(500)
        .json({ ok: false, msg: "Could not load report details." });
    }
  },
);

router.patch(
  "/api/admin/reports/:reportType/:reportId",
  requireAdminSecret,
  async (req, res) => {
    const { reportType, reportId } = req.params;
    const { status, action, suspensionHours, reviewNote } = req.body || {};
    const tables = {
      account: "user_reports",
      chat: "abuse_reports",
      bubble: "bubble_reports",
      post: "bubble_post_reports",
    };
    if (
      !tables[reportType] ||
      !reportIdIsValid(reportId) ||
      (status && !reportStatus.has(status)) ||
      (action && !["remove_content", "suspend_user", "delete_user"].includes(action))
    ) {
      return res.status(400).json({ ok: false, msg: "Invalid report action." });
    }
    if (action === "suspend_user" && !suspensionHoursAllowed.has(Number(suspensionHours ?? 24))) {
      return res.status(400).json({ ok: false, msg: "Choose a 1 hour, 1 day, 3 day, 7 day, or 30 day suspension." });
    }
    const client = await pool.connect();
    let deletedUserId = null;
    let revokedUserId = null;
    let suspendedUntil = null;
    let mediaFiles = [];
    try {
      await client.query("BEGIN");
      const table = tables[reportType];
      const targetUserExpression = reportType === "post"
        ? "(SELECT author_id FROM bubble_posts WHERE id = r.post_id)"
        : reportType === "bubble"
          ? "(SELECT owner_id FROM bubbles WHERE id = r.bubble_id)"
          : "r.reported_user_id";
      const contentIdExpression = reportType === "post" ? ", r.post_id AS content_id" : "";
      const reportResult = await client.query(
        `SELECT r.id, r.status, ${targetUserExpression} AS target_id${contentIdExpression} FROM ${table} r WHERE r.id = $1 FOR UPDATE OF r`,
        [reportId],
      );
      const report = reportResult.rows[0];
      if (!report) {
        await client.query("ROLLBACK");
        return res.status(404).json({ ok: false, msg: "Report not found." });
      }
      if (action === "remove_content") {
        if (reportType !== "post") {
          await client.query("ROLLBACK");
          return res
            .status(400)
            .json({
              ok: false,
              msg: "Only reported bubble posts can be removed from this panel.",
            });
        }
        await client.query(
          "UPDATE bubble_posts SET deleted_at = COALESCE(deleted_at, NOW()) WHERE id = $1",
          [report.content_id],
        );
        await client.query(
          `UPDATE ${table} SET status = 'resolved', reviewed_at = NOW(), reviewed_by = NULL, review_note = $2 WHERE id = $1`,
          [reportId, String(reviewNote || '').trim().slice(0, 2000)],
        );

      } else if (action === "suspend_user") {
        if (!report.target_id) {
          await client.query("ROLLBACK");
          return res
            .status(400)
            .json({
              ok: false,
              msg: "This report has no associated user account to suspend.",
            });
        }
        const hours = Number(suspensionHours ?? 24);
        const suspensionResult = await client.query(
          `UPDATE users SET acc_status = 'disabled',
            disabled_until = GREATEST(COALESCE(disabled_until, NOW()), NOW() + ($1 * INTERVAL '1 hour'))
           WHERE id = $2 RETURNING disabled_until`,
          [hours, report.target_id],
        );
        if (!suspensionResult.rows.length) {
          await client.query("ROLLBACK");
          return res.status(404).json({ ok: false, msg: "The reported user no longer exists." });
        }
        revokedUserId = String(report.target_id);
        suspendedUntil = suspensionResult.rows[0].disabled_until;
        await client.query("DELETE FROM push_tokens WHERE user_id = $1", [report.target_id]);
        await client.query(
          "UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL",
          [report.target_id],
        );
        await client.query(
          `UPDATE ${table} SET status = COALESCE($2, status), reviewed_at = NOW(), reviewed_by = NULL, review_note = $3 WHERE id = $1`,
          [reportId, status || null, String(reviewNote || '').trim().slice(0, 2000)],
        );
      } else if (action === "delete_user") {
        if (!report.target_id) {
          await client.query("ROLLBACK");
          return res.status(400).json({ ok: false, msg: "This report has no associated user account to delete." });
        }
        const targetUserId = String(report.target_id);
        const { rows: users } = await client.query(
          "SELECT id FROM users WHERE id = $1 FOR UPDATE",
          [targetUserId],
        );
        if (!users.length) {
          await client.query("ROLLBACK");
          return res.status(404).json({ ok: false, msg: "The reported user no longer exists." });
        }
        const { rows: mediaRows } = await client.query(
          "SELECT filename FROM uploaded_media WHERE owner_id = $1 FOR UPDATE",
          [targetUserId],
        );
        mediaFiles = mediaRows.map(({ filename }) => filename);
        await client.query(
          "DELETE FROM user_reports WHERE reporter_id = $1 OR reported_user_id = $1",
          [targetUserId],
        );
        await client.query(`
          DELETE FROM chats c
          WHERE c.type = 'private'
            AND EXISTS (SELECT 1 FROM chat_members mine WHERE mine.chat_id = c.id AND mine.user_id = $1)
        `, [targetUserId]);
        await client.query(
          "DELETE FROM pending_messages WHERE sender_id = $1 OR toUser = $1",
          [targetUserId],
        );
        await client.query(
          "DELETE FROM message_media_refs WHERE sender_id = $1 OR filename = ANY($2::text[])",
          [targetUserId, mediaFiles],
        );
        await client.query(
          "UPDATE uploaded_media SET owner_id = '' WHERE owner_id = $1",
          [targetUserId],
        );
        const { rows: deletedUsers } = await client.query(
          "DELETE FROM users WHERE id = $1 RETURNING id",
          [targetUserId],
        );
        if (!deletedUsers.length) {
          await client.query("ROLLBACK");
          return res.status(404).json({ ok: false, msg: "The reported user no longer exists." });
        }
        deletedUserId = targetUserId;
      } else if (status) {
        await client.query(
          `UPDATE ${table} SET status = $2, reviewed_at = CASE WHEN $2 = 'open' THEN NULL ELSE NOW() END, reviewed_by = NULL, review_note = $3 WHERE id = $1`,
          [reportId, status, String(reviewNote || '').trim().slice(0, 2000)],
        );
      } else {
        await client.query("ROLLBACK");
        return res
          .status(400)
          .json({ ok: false, msg: "Choose a status or moderation action." });
      }
      await client.query("COMMIT");
      let mediaCleanup = { deleted: 0, failed: 0 };
      if (deletedUserId) {
        try {
          const { rows: unusedMediaRows } = mediaFiles.length
            ? await pool.query(`
              SELECT media.filename
              FROM uploaded_media media
              WHERE media.filename = ANY($1::text[])
                AND NOT (${uploadedMediaIsReferenced})
            `, [mediaFiles])
            : { rows: [] };
          const unusedFiles = unusedMediaRows.map(({ filename }) => filename);
          const outcomes = await deleteStoredMediaBatch(unusedFiles);
          const deletedFiles = outcomes.filter((outcome) => outcome.ok).map((outcome) => outcome.identifier);
          mediaCleanup = {
            deleted: deletedFiles.length,
            failed: outcomes.filter((outcome) => !outcome.ok).length,
            retained: mediaFiles.length - unusedFiles.length,
          };
          for (const outcome of outcomes.filter((item) => !item.ok)) {
            console.error("[admin user media deletion error]", outcome.identifier, outcome.error?.message || outcome.error);
          }
          if (deletedFiles.length) {
            try {
              await pool.query("DELETE FROM uploaded_media WHERE filename = ANY($1::text[])", [deletedFiles]);
            } catch (error) {
              mediaCleanup.failed += deletedFiles.length;
              console.error("[admin user media metadata cleanup error]", error?.message || error);
            }
          }
        } catch (error) {
          mediaCleanup.failed = mediaFiles.length;
          console.error("[admin user media deletion error]", error?.message || error);
        }
      }
      const userToDisconnect = deletedUserId || revokedUserId;
      const io = globalThis.__qikchatIO;
      if (userToDisconnect && io) {
        try {
          const sockets = await io.in(userToDisconnect).fetchSockets();
          for (const socket of sockets) socket.disconnect(true);
        } catch (error) {
          console.error("[admin user socket cleanup error]", error?.message || error);
        }
      }
      return res.json({
        ok: true,
        status:
          action === "remove_content" ? "resolved" : action === "delete_user" ? "deleted" : status || report.status,
        action: action || null,
        ...(deletedUserId ? { deletedUserId, mediaCleanup } : {}),
        ...(suspendedUntil ? { suspendedUntil } : {}),
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      console.error("[admin report action error]", error?.message || error);
      return res
        .status(500)
        .json({ ok: false, msg: "Could not apply this report action." });
    } finally {
      client.release();
    }
  },
);

export default router;
