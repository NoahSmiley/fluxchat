-- The full schema. db::migrate splits this file on semicolons, so neither
-- statements nor comments may contain one. Columns added after a table first
-- shipped also appear in db::UPGRADES, which brings older databases up to date.

-- Auth tables keep Better Auth's column names.
CREATE TABLE IF NOT EXISTS "user" (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    username TEXT UNIQUE NOT NULL,
    email TEXT UNIQUE NOT NULL,
    emailVerified INTEGER NOT NULL DEFAULT 0,
    image TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    public_key TEXT,
    ring_style TEXT NOT NULL DEFAULT 'default',
    ring_spin INTEGER NOT NULL DEFAULT 0,
    ring_pattern_seed INTEGER,
    banner_css TEXT,
    banner_pattern_seed INTEGER,
    steam_id TEXT,
    status TEXT NOT NULL DEFAULT 'online',
    intro_sound_attachment_id TEXT,
    exit_sound_attachment_id TEXT
);

CREATE TABLE IF NOT EXISTS "session" (
    id TEXT PRIMARY KEY,
    userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    token TEXT UNIQUE NOT NULL,
    expiresAt TEXT NOT NULL,
    ipAddress TEXT,
    userAgent TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "account" (
    id TEXT PRIMARY KEY,
    userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    accountId TEXT NOT NULL,
    providerId TEXT NOT NULL,
    accessToken TEXT,
    refreshToken TEXT,
    accessTokenExpiresAt TEXT,
    refreshTokenExpiresAt TEXT,
    scope TEXT,
    password TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "servers" (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES "user"(id),
    invite_code TEXT UNIQUE NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "channels" (
    id TEXT PRIMARY KEY,
    server_id TEXT NOT NULL REFERENCES "servers"(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    bitrate INTEGER,
    parent_id TEXT REFERENCES "channels"(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    is_room INTEGER NOT NULL DEFAULT 0,
    creator_id TEXT,
    is_locked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS "messages" (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES "channels"(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL REFERENCES "user"(id),
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    edited_at TEXT,
    -- JSON array of the link embeds, once unfurled (NULL until then).
    embeds TEXT,
    -- The author removed the embeds.
    suppress_embeds INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_messages_channel_time ON messages(channel_id, created_at);

CREATE TABLE IF NOT EXISTS "memberships" (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    server_id TEXT NOT NULL REFERENCES "servers"(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member',
    joined_at TEXT NOT NULL,
    role_updated_at TEXT,
    PRIMARY KEY (user_id, server_id)
);

CREATE TABLE IF NOT EXISTS "email_whitelist" (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    added_by TEXT NOT NULL REFERENCES "user"(id),
    added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "reactions" (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL REFERENCES "messages"(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    emoji TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reactions_message ON reactions(message_id);

CREATE TABLE IF NOT EXISTS "dm_channels" (
    id TEXT PRIMARY KEY,
    user1_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    user2_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dm_channels_users ON dm_channels(user1_id, user2_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_dm_channels_pair ON dm_channels(user1_id, user2_id);

CREATE TABLE IF NOT EXISTS "dm_messages" (
    id TEXT PRIMARY KEY,
    dm_channel_id TEXT NOT NULL REFERENCES "dm_channels"(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL REFERENCES "user"(id),
    ciphertext TEXT NOT NULL,
    mls_epoch INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dm_messages_channel_time ON dm_messages(dm_channel_id, created_at);

CREATE TABLE IF NOT EXISTS "attachments" (
    id TEXT PRIMARY KEY,
    message_id TEXT REFERENCES "messages"(id) ON DELETE CASCADE,
    uploader_id TEXT NOT NULL REFERENCES "user"(id),
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);

-- Unfurled links. data is the embed as JSON (the literal null when the link
-- shows nothing), title, description and domain are kept for reading the table.
CREATE TABLE IF NOT EXISTS "link_previews" (
    url TEXT PRIMARY KEY,
    title TEXT,
    description TEXT,
    image TEXT,
    domain TEXT,
    fetched_at TEXT NOT NULL,
    data TEXT
);

-- Images and videos in embeds, served by the media proxy as /api/embed-media/id.
-- Images are kept on disk under the upload directory, videos stream through.
CREATE TABLE IF NOT EXISTS "embed_media" (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    content_type TEXT,
    width INTEGER,
    height INTEGER,
    fetched_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "soundboard_sounds" (
    id TEXT PRIMARY KEY,
    server_id TEXT NOT NULL REFERENCES "servers"(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    emoji TEXT,
    audio_attachment_id TEXT NOT NULL REFERENCES "attachments"(id) ON DELETE CASCADE,
    volume REAL NOT NULL DEFAULT 1.0,
    created_by TEXT NOT NULL REFERENCES "user"(id),
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_soundboard_server ON soundboard_sounds(server_id);

CREATE TABLE IF NOT EXISTS "soundboard_favorites" (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    sound_id TEXT NOT NULL REFERENCES soundboard_sounds(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, sound_id)
);

CREATE TABLE IF NOT EXISTS "custom_emojis" (
    id TEXT PRIMARY KEY,
    server_id TEXT NOT NULL REFERENCES "servers"(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    attachment_id TEXT NOT NULL REFERENCES "attachments"(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    uploader_id TEXT NOT NULL REFERENCES "user"(id),
    created_at TEXT NOT NULL,
    UNIQUE(server_id, name)
);
CREATE INDEX IF NOT EXISTS idx_custom_emojis_server ON custom_emojis(server_id);

CREATE TABLE IF NOT EXISTS "standard_emoji_favorites" (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    emoji TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, emoji)
);

CREATE TABLE IF NOT EXISTS "custom_emoji_favorites" (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    emoji_id TEXT NOT NULL REFERENCES custom_emojis(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, emoji_id)
);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    message_id,
    plaintext,
    tokenize='porter unicode61'
);

-- E2EE: each member's copy of the server's group key, wrapped for them by sender_id.
CREATE TABLE IF NOT EXISTS "server_keys" (
    server_id TEXT NOT NULL REFERENCES "servers"(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    encrypted_key TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (server_id, user_id)
);

CREATE TABLE IF NOT EXISTS "roadmap_items" (
    id TEXT PRIMARY KEY,
    server_id TEXT NOT NULL REFERENCES "servers"(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'planned',
    category TEXT,
    created_by TEXT NOT NULL REFERENCES "user"(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_roadmap_server ON roadmap_items(server_id);

CREATE TABLE IF NOT EXISTS "gallery_sets" (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    creator_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    cover_attachment_id TEXT REFERENCES "attachments"(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gallery_sets_creator ON gallery_sets(creator_id);

CREATE TABLE IF NOT EXISTS "gallery_set_images" (
    id TEXT PRIMARY KEY,
    set_id TEXT NOT NULL REFERENCES "gallery_sets"(id) ON DELETE CASCADE,
    attachment_id TEXT NOT NULL REFERENCES "attachments"(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gallery_set_images_set ON gallery_set_images(set_id);

CREATE TABLE IF NOT EXISTS "gallery_subscriptions" (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    set_id TEXT NOT NULL REFERENCES "gallery_sets"(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, set_id)
);

-- Spotify / YouTube group listening.
CREATE TABLE IF NOT EXISTS "listening_sessions" (
    id TEXT PRIMARY KEY,
    voice_channel_id TEXT NOT NULL,
    host_user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    current_track_uri TEXT,
    current_track_position_ms INTEGER DEFAULT 0,
    is_playing INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "session_queue" (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES "listening_sessions"(id) ON DELETE CASCADE,
    track_uri TEXT NOT NULL,
    track_name TEXT NOT NULL,
    track_artist TEXT NOT NULL,
    track_album TEXT,
    track_image_url TEXT,
    track_duration_ms INTEGER NOT NULL,
    added_by_user_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'spotify'
)
