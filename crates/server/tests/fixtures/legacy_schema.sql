-- Tables as an early production database had them, before the columns in
-- db::UPGRADES existed.
CREATE TABLE "user" (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    username TEXT UNIQUE NOT NULL,
    email TEXT UNIQUE NOT NULL,
    emailVerified INTEGER NOT NULL DEFAULT 0,
    image TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
);
CREATE TABLE "account" (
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
CREATE TABLE "servers" (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES "user"(id),
    invite_code TEXT UNIQUE NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE "channels" (
    id TEXT PRIMARY KEY,
    server_id TEXT NOT NULL REFERENCES "servers"(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    bitrate INTEGER,
    created_at TEXT NOT NULL
);
CREATE TABLE "memberships" (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    server_id TEXT NOT NULL REFERENCES "servers"(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member',
    joined_at TEXT NOT NULL,
    PRIMARY KEY (user_id, server_id)
);
CREATE TABLE "listening_sessions" (
    id TEXT PRIMARY KEY,
    voice_channel_id TEXT NOT NULL,
    host_user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    current_track_uri TEXT,
    current_track_position_ms INTEGER DEFAULT 0,
    is_playing INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE "session_queue" (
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
    created_at TEXT NOT NULL
)
