export const up = async (client) => {
  await client.query(`CREATE EXTENSION IF NOT EXISTS "pgcrypto";`);

  await client.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      email TEXT UNIQUE,
      google_sub TEXT,
      qiktag TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      avatar TEXT,
      is_pro BOOLEAN DEFAULT false,
      intro TEXT,
      profile_status TEXT,
      birthdate DATE,
      tags JSONB,
      acc_status TEXT NOT NULL DEFAULT 'active',
      joined_at TIMESTAMP DEFAULT NOW(),
      read_receipts_enabled BOOLEAN NOT NULL DEFAULT true,
      online_status_visible BOOLEAN NOT NULL DEFAULT true,
      qiktag_discoverable BOOLEAN NOT NULL DEFAULT true,
      disabled_until TIMESTAMPTZ,
      notification_preferences JSONB NOT NULL DEFAULT '{"chat_requests": true, "mentions_tags": true, "comments": true}'::jsonb
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS users_google_sub_unique_idx
      ON users (google_sub) WHERE google_sub IS NOT NULL;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS read_receipts_enabled BOOLEAN NOT NULL DEFAULT true;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS online_status_visible BOOLEAN NOT NULL DEFAULT true;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS qiktag_discoverable BOOLEAN NOT NULL DEFAULT true;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_until TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS notification_preferences JSONB NOT NULL DEFAULT '{"chat_requests": true, "mentions_tags": true, "comments": true}'::jsonb;
  `);
  
  await client.query(`
    CREATE TABLE IF NOT EXISTS push_tokens (
      token TEXT PRIMARY KEY,
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      device_id INTEGER,
      platform TEXT,
      updated_at TIMESTAMP DEFAULT NOW()
    );
    ALTER TABLE push_tokens ADD COLUMN IF NOT EXISTS device_id INTEGER;
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS chat_devices (
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_id INTEGER NOT NULL CHECK (device_id > 0),
      platform TEXT,
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, device_id)
    );
    CREATE INDEX IF NOT EXISTS chat_devices_recent_idx ON chat_devices (user_id, last_seen_at DESC);

    CREATE TABLE IF NOT EXISTS chat_preferences (
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      chat_id UUID NOT NULL,
      muted BOOLEAN NOT NULL DEFAULT false,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, chat_id)
    );

    -- Message identifiers and ownership metadata only; message bodies remain client-side/transit-only.
    CREATE TABLE IF NOT EXISTS chat_message_refs (
      id TEXT PRIMARY KEY,
      chat_id UUID NOT NULL,
      sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      room_type TEXT NOT NULL CHECK (room_type IN ('private', 'group')),
      created_at BIGINT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS chat_message_refs_chat_created_idx
      ON chat_message_refs (chat_id, created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS chat_polls (
      message_id TEXT PRIMARY KEY REFERENCES chat_message_refs(id) ON DELETE CASCADE,
      chat_id UUID NOT NULL,
      sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      option_count SMALLINT NOT NULL CHECK (option_count BETWEEN 2 AND 8),
      allow_multiple_options BOOLEAN NOT NULL DEFAULT false,
      anonymous_voting BOOLEAN NOT NULL DEFAULT false,
      expires_at BIGINT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE chat_polls ADD COLUMN IF NOT EXISTS expires_at BIGINT;
    ALTER TABLE chat_polls ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    UPDATE chat_polls SET updated_at = NOW() WHERE updated_at IS NULL;
    ALTER TABLE chat_polls ALTER COLUMN updated_at SET DEFAULT NOW();
    ALTER TABLE chat_polls ALTER COLUMN updated_at SET NOT NULL;
    ALTER TABLE chat_polls ALTER COLUMN expires_at DROP NOT NULL;
    CREATE INDEX IF NOT EXISTS chat_polls_expiry_idx ON chat_polls (expires_at);
    CREATE INDEX IF NOT EXISTS chat_polls_activity_idx ON chat_polls (updated_at);
    CREATE TABLE IF NOT EXISTS chat_poll_votes (
      message_id TEXT NOT NULL REFERENCES chat_polls(message_id) ON DELETE CASCADE,
      voter_key TEXT NOT NULL,
      voter_id UUID,
      option_indices SMALLINT[] NOT NULL,
      voter JSONB,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (message_id, voter_key)
    );
    CREATE INDEX IF NOT EXISTS chat_poll_votes_message_idx ON chat_poll_votes (message_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS group_message_reads (
      message_id TEXT NOT NULL REFERENCES chat_message_refs(id) ON DELETE CASCADE,
      chat_id UUID NOT NULL,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      seen_at BIGINT NOT NULL,
      PRIMARY KEY (message_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS group_message_reads_chat_user_idx
      ON group_message_reads (chat_id, user_id, seen_at DESC);
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS users_login_activity (
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      auth_method TEXT CHECK (auth_method IN ('phone', 'email', 'google')),
      last_login TIMESTAMP,
      last_login_device_name TEXT
    )
  `)

  await client.query(`
    CREATE TABLE IF NOT EXISTS chat_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      sender_id UUID REFERENCES users(id) ON DELETE CASCADE,
      receiver_id UUID REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE (sender_id, receiver_id)
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS chats (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      type TEXT NOT NULL CHECK (type IN ('private', 'group')),
      name TEXT,
      avatar TEXT,
      created_at TIMESTAMP DEFAULT NOW(),
      disappearing_enabled BOOLEAN DEFAULT false,
      disappearing_duration INTERVAL,
      destructed_at TIMESTAMPTZ
    );
    ALTER TABLE chats ADD COLUMN IF NOT EXISTS destructed_at TIMESTAMPTZ;
  `);

  await client.query(`
    DO $$
    BEGIN
      ALTER TABLE chat_preferences ADD CONSTRAINT chat_preferences_chat_fk
        FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
    DO $$
    BEGIN
      ALTER TABLE chat_message_refs ADD CONSTRAINT chat_message_refs_chat_fk
        FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
    DO $$
    BEGIN
      ALTER TABLE chat_polls ADD CONSTRAINT chat_polls_chat_fk
        FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
    DO $$
    BEGIN
      ALTER TABLE group_message_reads ADD CONSTRAINT group_message_reads_chat_fk
        FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS chat_members (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      chat_id UUID REFERENCES chats(id) ON DELETE CASCADE,
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      nickname TEXT,
      role TEXT CHECK (role IN ('owner','admin','member')) DEFAULT 'member',
      joined_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(chat_id, user_id)
    );
    UPDATE chats c
    SET created_at = COALESCE(
      (SELECT MIN(cm.joined_at) FROM chat_members cm WHERE cm.chat_id = c.id),
      NOW()
    )
    WHERE created_at IS NULL;
    ALTER TABLE chats ALTER COLUMN created_at SET DEFAULT NOW();
    ALTER TABLE chats ALTER COLUMN created_at SET NOT NULL;
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS group_change_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      chat_id UUID NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      requested_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      request_type TEXT NOT NULL CHECK (request_type IN ('name', 'icon', 'disappearing')),
      payload JSONB NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      reviewed_at TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS group_change_requests_pending_idx
      ON group_change_requests(chat_id, status, created_at);
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS group_permissions (
      chat_id UUID PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      add_members_policy TEXT NOT NULL DEFAULT 'admins' CHECK (add_members_policy IN ('admins', 'everyone')),
      share_group_policy TEXT NOT NULL DEFAULT 'admins' CHECK (share_group_policy IN ('admins', 'everyone')),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS group_invite_links (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      chat_id UUID NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS group_invite_links_chat_idx ON group_invite_links(chat_id);
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS signal_devices (
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_id INTEGER NOT NULL,
      device_uuid UUID NOT NULL,
      registration_id INTEGER NOT NULL,
      identity_key TEXT NOT NULL,
      signed_prekey_id INTEGER NOT NULL,
      signed_prekey_public TEXT NOT NULL,
      signed_prekey_signature TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT true,
      revoked BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, device_id),
      UNIQUE (user_id, device_uuid)
    );

    CREATE TABLE IF NOT EXISTS signal_one_time_prekeys (
      user_id UUID NOT NULL,
      device_id INTEGER NOT NULL,
      prekey_id INTEGER NOT NULL,
      public_key TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, device_id, prekey_id),
      FOREIGN KEY (user_id, device_id) REFERENCES signal_devices(user_id, device_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS signal_consumed_prekeys (
      user_id UUID NOT NULL,
      device_id INTEGER NOT NULL,
      prekey_id INTEGER NOT NULL,
      consumed_at TIMESTAMP NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, device_id, prekey_id),
      FOREIGN KEY (user_id, device_id) REFERENCES signal_devices(user_id, device_id) ON DELETE CASCADE
    );

    ALTER TABLE signal_devices ADD COLUMN IF NOT EXISTS revoked BOOLEAN NOT NULL DEFAULT false;
    CREATE INDEX IF NOT EXISTS signal_devices_active_idx ON signal_devices (user_id, active, revoked);
    CREATE TABLE IF NOT EXISTS signal_identity_changes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_id INTEGER NOT NULL,
      old_identity_key TEXT NOT NULL,
      new_identity_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      resolved_at TIMESTAMP,
      UNIQUE(user_id, device_id, new_identity_key)
    );
    CREATE TABLE IF NOT EXISTS encrypted_backups (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      ciphertext TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS group_key_epochs (
      chat_id UUID PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      epoch INTEGER NOT NULL DEFAULT 1,
      rotated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      rotated_by UUID REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS abuse_reports (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      reporter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      chat_id UUID,
      reported_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      encrypted_evidence TEXT NOT NULL,
      message_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      status TEXT NOT NULL DEFAULT 'open'
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS pending_chat_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient_device_id INTEGER NOT NULL DEFAULT 1,
      event_name TEXT NOT NULL,
      payload JSONB NOT NULL,
      dedupe_key TEXT,
      event_phase SMALLINT NOT NULL DEFAULT 0,
      event_sequence BIGINT,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    ALTER TABLE pending_chat_events ADD COLUMN IF NOT EXISTS dedupe_key TEXT;
    ALTER TABLE pending_chat_events ADD COLUMN IF NOT EXISTS recipient_device_id INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE pending_chat_events ADD COLUMN IF NOT EXISTS event_phase SMALLINT NOT NULL DEFAULT 0;
    ALTER TABLE pending_chat_events ADD COLUMN IF NOT EXISTS event_sequence BIGINT;

    CREATE TABLE IF NOT EXISTS chat_event_counters (
      recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_id INTEGER NOT NULL DEFAULT 1,
      last_sequence BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (recipient_id, device_id)
    );
    ALTER TABLE chat_event_counters ADD COLUMN IF NOT EXISTS device_id INTEGER NOT NULL DEFAULT 1;
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint constraint_row
        WHERE constraint_row.conrelid = 'chat_event_counters'::regclass
          AND constraint_row.contype = 'p'
          AND constraint_row.conkey = ARRAY[
            (SELECT attnum FROM pg_attribute WHERE attrelid = 'chat_event_counters'::regclass AND attname = 'recipient_id'),
            (SELECT attnum FROM pg_attribute WHERE attrelid = 'chat_event_counters'::regclass AND attname = 'device_id')
          ]::smallint[]
      ) THEN
        ALTER TABLE chat_event_counters DROP CONSTRAINT IF EXISTS chat_event_counters_pkey;
        ALTER TABLE chat_event_counters ADD PRIMARY KEY (recipient_id, device_id);
      END IF;
    END $$;

    WITH recipient_max AS (
      SELECT recipient_id, recipient_device_id, COALESCE(MAX(event_sequence), 0) AS last_sequence
      FROM pending_chat_events
      GROUP BY recipient_id, recipient_device_id
    ), missing_sequences AS (
      SELECT event.id,
        COALESCE(recipient_max.last_sequence, 0) + ROW_NUMBER() OVER (
          PARTITION BY event.recipient_id, event.recipient_device_id ORDER BY event.created_at ASC, event.id ASC
        ) AS assigned_sequence
      FROM pending_chat_events event
      LEFT JOIN recipient_max
        ON recipient_max.recipient_id = event.recipient_id
       AND recipient_max.recipient_device_id = event.recipient_device_id
      WHERE event.event_sequence IS NULL
    )
    UPDATE pending_chat_events event
    SET event_sequence = missing_sequences.assigned_sequence
    FROM missing_sequences
    WHERE event.id = missing_sequences.id;

    UPDATE pending_chat_events
    SET event_phase = CASE
      WHEN event_name IN ('message:reaction', 'poll:vote', 'poll:ended', 'message:status', 'group:message:read')
        OR event_name LIKE 'command:%'
        OR event_name LIKE 'messageCommands:%' THEN 1
      ELSE 0
    END
    WHERE event_phase IS DISTINCT FROM CASE
      WHEN event_name IN ('message:reaction', 'poll:vote', 'poll:ended', 'message:status', 'group:message:read')
        OR event_name LIKE 'command:%'
        OR event_name LIKE 'messageCommands:%' THEN 1
      ELSE 0
    END;

    ALTER TABLE pending_chat_events ALTER COLUMN event_sequence SET NOT NULL;
    INSERT INTO chat_event_counters (recipient_id, device_id, last_sequence)
    SELECT recipient_id, recipient_device_id, MAX(event_sequence)
    FROM pending_chat_events
    GROUP BY recipient_id, recipient_device_id
    ON CONFLICT (recipient_id, device_id) DO UPDATE
      SET last_sequence = GREATEST(chat_event_counters.last_sequence, EXCLUDED.last_sequence);

    CREATE INDEX IF NOT EXISTS pending_chat_events_recipient_idx
      ON pending_chat_events (recipient_id, created_at, id);
    DROP INDEX IF EXISTS pending_chat_events_recipient_sequence_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS pending_chat_events_recipient_device_sequence_idx
      ON pending_chat_events (recipient_id, recipient_device_id, event_sequence);
    CREATE INDEX IF NOT EXISTS pending_chat_events_device_phase_sequence_idx
      ON pending_chat_events (recipient_id, recipient_device_id, event_phase, event_sequence);
    DROP INDEX IF EXISTS pending_chat_events_dedupe_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS pending_chat_events_recipient_device_dedupe_idx
      ON pending_chat_events (recipient_id, recipient_device_id, event_name, dedupe_key)
      WHERE dedupe_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS private_message_status (
      message_id TEXT PRIMARY KEY,
      chat_id UUID NOT NULL,
      sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('Sent', 'Delivered', 'Seen')),
      status_at BIGINT NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS private_message_status_chat_sender_idx
      ON private_message_status (chat_id, sender_id, updated_at);

    CREATE TABLE IF NOT EXISTS pending_messages (
      id TEXT,
      chat_id TEXT,
      sender_id TEXT,
      content TEXT,
      type TEXT,
      content_url TEXT,
      voice_data TEXT,
      reply_to TEXT,
      edited BOOLEAN DEFAULT false,
      deleted BOOLEAN DEFAULT false,
      disappearing_millisecs INTEGER,
      status TEXT,
      status_at TEXT,
      created_at TEXT,
      toUser TEXT NOT NULL,
      room_type TEXT DEFAULT 'private',
      attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
      sender_device_id INTEGER,
      recipient_device_id INTEGER NOT NULL DEFAULT 1,
      queued_at TIMESTAMP NOT NULL DEFAULT NOW(),
      PRIMARY KEY (id, toUser, recipient_device_id)
    );

    ALTER TABLE pending_messages ADD COLUMN IF NOT EXISTS sender_device_id INTEGER;
    ALTER TABLE pending_messages ADD COLUMN IF NOT EXISTS recipient_device_id INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE pending_messages ADD COLUMN IF NOT EXISTS disappearing_millisecs INTEGER;
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint constraint_row
        WHERE constraint_row.conrelid = 'pending_messages'::regclass
          AND constraint_row.contype = 'p'
          AND constraint_row.conkey = ARRAY[
            (SELECT attnum FROM pg_attribute WHERE attrelid = 'pending_messages'::regclass AND attname = 'id'),
            (SELECT attnum FROM pg_attribute WHERE attrelid = 'pending_messages'::regclass AND attname = 'touser'),
            (SELECT attnum FROM pg_attribute WHERE attrelid = 'pending_messages'::regclass AND attname = 'recipient_device_id')
          ]::smallint[]
      ) THEN
        ALTER TABLE pending_messages DROP CONSTRAINT IF EXISTS pending_messages_pkey;
        ALTER TABLE pending_messages DROP CONSTRAINT IF EXISTS pending_messages_id_key;
        ALTER TABLE pending_messages ADD PRIMARY KEY (id, toUser, recipient_device_id);
      END IF;
    END $$;

    ALTER TABLE pending_messages ADD COLUMN IF NOT EXISTS queued_at TIMESTAMP NOT NULL DEFAULT NOW();
    ALTER TABLE pending_messages ADD COLUMN IF NOT EXISTS attachments JSONB NOT NULL DEFAULT '[]'::jsonb;
    CREATE INDEX IF NOT EXISTS pending_messages_expiry_idx ON pending_messages (queued_at);
    CREATE INDEX IF NOT EXISTS pending_messages_recipient_device_idx
      ON pending_messages (toUser, recipient_device_id, queued_at, id);

    CREATE TABLE IF NOT EXISTS message_media_refs (
      message_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      filename TEXT NOT NULL,
      PRIMARY KEY (message_id, filename)
    );
    CREATE INDEX IF NOT EXISTS message_media_refs_filename_idx ON message_media_refs (filename);
    CREATE TABLE IF NOT EXISTS uploaded_media (
      filename TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    DO $$
    BEGIN
      ALTER TABLE pending_messages ADD COLUMN voice_data TEXT;
    EXCEPTION
      WHEN duplicate_column THEN NULL;
    END $$;
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS abuse_reports (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      reporter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      chat_id UUID,
      reported_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      encrypted_evidence TEXT NOT NULL,
      message_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      status TEXT NOT NULL DEFAULT 'open'
    );

    CREATE TABLE IF NOT EXISTS call_history (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      call_id TEXT NOT NULL,
      chat_id UUID REFERENCES chats(id) ON DELETE SET NULL,
      caller_id UUID REFERENCES users(id) ON DELETE SET NULL,
      recipient_id UUID REFERENCES users(id) ON DELETE SET NULL,
      kind TEXT NOT NULL CHECK (kind IN ('audio', 'video')),
      status TEXT NOT NULL,
      started_at TIMESTAMP NOT NULL DEFAULT NOW(),
      answered_at TIMESTAMP,
      ended_at TIMESTAMP,
      duration_seconds INTEGER DEFAULT 0,
      UNIQUE(call_id, caller_id, recipient_id)
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS qr_tokens (
      token_hash TEXT PRIMARY KEY,
      owner_user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMP DEFAULT NOW(),
      expires_at TIMESTAMP NOT NULL,
      used_at TIMESTAMP,
      used_by UUID REFERENCES users(id) ON DELETE SET NULL,
      one_time BOOLEAN NOT NULL DEFAULT true
    );
    ALTER TABLE qr_tokens ADD COLUMN IF NOT EXISTS one_time BOOLEAN NOT NULL DEFAULT true;
  `);
  
  
  // await client.query(`
  //   CREATE TABLE IF NOT EXISTS followers (
  //     user_id UUID REFERENCES users(id) ON DELETE CASCADE PRIMARY KEY,
  //     follower_id UUID REFERENCES users(id) ON DELETE CASCADE,
  //     followed_at TIMESTAMP DEFAULT NOW(),
  //   );
  // `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS email_verif_codes (
        email TEXT PRIMARY KEY,
        verification_code TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        expires_at TIMESTAMP NOT NULL,
        verified_at TIMESTAMPTZ
      );
      ALTER TABLE email_verif_codes ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
    `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS password_reset_codes (
      email TEXT PRIMARY KEY REFERENCES users(email) ON DELETE CASCADE,
      verification_code TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    );
  `);

  await client.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_name = 'password_reset_codes'
      ) THEN
        CREATE TABLE password_reset_codes (
          email TEXT PRIMARY KEY REFERENCES users(email) ON DELETE CASCADE,
          verification_code TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          expires_at TIMESTAMPTZ NOT NULL
        );
      ELSIF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'password_reset_codes' AND column_name = 'reset_code'
      ) AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'password_reset_codes' AND column_name = 'verification_code'
      ) THEN
        ALTER TABLE password_reset_codes RENAME COLUMN reset_code TO verification_code;
      ELSIF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'password_reset_codes' AND column_name = 'reset_code'
      ) THEN
        EXECUTE 'UPDATE password_reset_codes SET verification_code = reset_code WHERE verification_code IS NULL';
        ALTER TABLE password_reset_codes DROP COLUMN IF EXISTS reset_code;
      ELSE
        ALTER TABLE password_reset_codes ADD COLUMN IF NOT EXISTS verification_code TEXT;
      END IF;

      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'password_reset_codes'
          AND column_name = 'verification_code'
          AND is_nullable = 'YES'
      ) THEN
        DELETE FROM password_reset_codes WHERE verification_code IS NULL;
        ALTER TABLE password_reset_codes ALTER COLUMN verification_code SET NOT NULL;
      END IF;
    END $$;
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS user_follows (
      follower_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      followed_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (follower_id, followed_id),
      CHECK (follower_id <> followed_id)
    );
    CREATE INDEX IF NOT EXISTS user_follows_followed_idx ON user_follows(followed_id, created_at DESC);
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS password_reset_codes (
      email TEXT PRIMARY KEY,
      verification_code TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      expires_at TIMESTAMP NOT NULL
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      read_receipts BOOLEAN DEFAULT false,
      allow_forwarding BOOLEAN DEFAULT false,
      allow_copying BOOLEAN DEFAULT false
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS user_privacy_settings (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      last_seen_visibility TEXT CHECK (last_seen_visibility IN ('everyone', 'contacts', 'nobody')) DEFAULT 'everyone',
      profile_photo_visibility TEXT CHECK (profile_photo_visibility IN ('everyone', 'contacts', 'nobody')) DEFAULT 'everyone',
      status_visibility TEXT CHECK (status_visibility IN ('everyone', 'contacts', 'nobody')) DEFAULT 'everyone'
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS group_policies (
      chat_id UUID PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      allow_forwarding BOOLEAN DEFAULT true,
      invite_links_enabled BOOLEAN DEFAULT false,
      admin_approval_required_before_adding_users BOOLEAN DEFAULT false
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS blocked_users (
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      blocked_user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      blocked_at TIMESTAMP DEFAULT NOW(),
      PRIMARY KEY (user_id, blocked_user_id)
    );
  `);
  
  await client.query(`
    CREATE TABLE IF NOT EXISTS message_reactions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      message_id TEXT NOT NULL,
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      reaction TEXT NOT NULL,
      reacted_at TIMESTAMP DEFAULT NOW(),
      toUser TEXT NOT NULL,
      UNIQUE (message_id, user_id)
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS bubbles (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL CHECK (char_length(name) BETWEEN 2 AND 60),
      description TEXT NOT NULL DEFAULT '',
      visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'private')),
      icon_url TEXT NOT NULL DEFAULT '',
      cover_url TEXT,
      tags JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days'),
      countdown JSONB
    );

    CREATE TABLE IF NOT EXISTS bubble_members (
      bubble_id UUID NOT NULL REFERENCES bubbles(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
      notifications_muted BOOLEAN NOT NULL DEFAULT false,
      crossfeed_muted BOOLEAN NOT NULL DEFAULT false,
      bubble_muted BOOLEAN NOT NULL DEFAULT false,
      joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (bubble_id, user_id)
    );
    ALTER TABLE bubble_members DROP CONSTRAINT IF EXISTS bubble_members_role_check;
    ALTER TABLE bubble_members ADD CONSTRAINT bubble_members_role_check
      CHECK (role IN ('owner', 'admin', 'moderator', 'member'));
    ALTER TABLE bubbles ALTER COLUMN visibility SET DEFAULT 'public';
    ALTER TABLE bubbles ALTER COLUMN icon_url SET DEFAULT '';
    ALTER TABLE bubbles ALTER COLUMN expires_at SET DEFAULT (NOW() + INTERVAL '30 days');
    ALTER TABLE bubble_members ADD COLUMN IF NOT EXISTS notifications_muted BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE bubble_members ADD COLUMN IF NOT EXISTS crossfeed_muted BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE bubble_members ADD COLUMN IF NOT EXISTS bubble_muted BOOLEAN NOT NULL DEFAULT false;
    INSERT INTO bubble_members (bubble_id, user_id, role)
    SELECT id, owner_id, 'owner' FROM bubbles
    ON CONFLICT (bubble_id, user_id) DO UPDATE SET role = 'owner';

    CREATE TABLE IF NOT EXISTS bubble_posts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      bubble_id UUID NOT NULL REFERENCES bubbles(id) ON DELETE CASCADE,
      author_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      caption TEXT NOT NULL DEFAULT '',
      location TEXT,
      notifications_on BOOLEAN NOT NULL DEFAULT true,
      profile_access BOOLEAN NOT NULL DEFAULT true,
      allow_save BOOLEAN NOT NULL DEFAULT false,
      attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '7 days'),
      deleted_at TIMESTAMPTZ,
      CHECK (char_length(caption) <= 5000)
    );
    ALTER TABLE bubble_posts ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
    UPDATE bubble_posts SET expires_at = created_at + INTERVAL '7 days' WHERE expires_at IS NULL;
    ALTER TABLE bubble_posts ALTER COLUMN expires_at SET DEFAULT (NOW() + INTERVAL '7 days');
    ALTER TABLE bubble_posts ALTER COLUMN expires_at SET NOT NULL;

    CREATE TABLE IF NOT EXISTS user_notifications (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
      bubble_id UUID REFERENCES bubbles(id) ON DELETE CASCADE,
      post_id UUID REFERENCES bubble_posts(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      read_at TIMESTAMPTZ,
      UNIQUE (recipient_id, type, post_id)
    );
    CREATE INDEX IF NOT EXISTS user_notifications_inbox_idx
      ON user_notifications (recipient_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS user_notifications_unread_idx
      ON user_notifications (recipient_id) WHERE read_at IS NULL;

    CREATE TABLE IF NOT EXISTS bubble_post_reactions (
      post_id UUID NOT NULL REFERENCES bubble_posts(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reaction TEXT NOT NULL CHECK (char_length(reaction) BETWEEN 1 AND 32),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (post_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS bubble_reports (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      bubble_id UUID NOT NULL REFERENCES bubbles(id) ON DELETE CASCADE,
      reporter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (bubble_id, reporter_id)
    );
    ALTER TABLE bubble_reports ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open';

    CREATE TABLE IF NOT EXISTS bubble_post_reports (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      post_id UUID NOT NULL REFERENCES bubble_posts(id) ON DELETE CASCADE,
      bubble_id UUID NOT NULL REFERENCES bubbles(id) ON DELETE CASCADE,
      reporter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (post_id, reporter_id)
    );

    CREATE INDEX IF NOT EXISTS bubbles_created_idx ON bubbles (created_at DESC, id);
    CREATE INDEX IF NOT EXISTS bubble_members_user_idx ON bubble_members (user_id, joined_at DESC);
    CREATE INDEX IF NOT EXISTS bubble_posts_feed_idx ON bubble_posts (bubble_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS bubble_posts_expiry_idx ON bubble_posts (expires_at) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS bubble_post_reactions_post_idx ON bubble_post_reactions (post_id, reaction);
    CREATE INDEX IF NOT EXISTS bubble_post_reports_queue_idx ON bubble_post_reports (bubble_id, status, created_at DESC);
  `);
};
