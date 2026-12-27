-- The full schema. db::migrate splits this file on semicolons, so neither
-- statements nor comments may contain one. Columns added after a table first
-- shipped also appear in db::UPGRADES, which brings older databases up to date.

-- Auth tables keep Better Auth's column names.
CREATE TABLE IF NOT EXISTS "user" (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    username TEXT UNIQUE NOT NULL,
    -- The account's address, which stays when the username changes: "<id>@flux.invalid" since
    -- accounts are Flux's own. Nothing is ever sent to it, and nobody is asked for a real one.
    email TEXT UNIQUE NOT NULL,
    emailVerified INTEGER NOT NULL DEFAULT 0,
    image TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    public_key TEXT,
    banner_css TEXT,
    status TEXT NOT NULL DEFAULT 'online',
    intro_sound_attachment_id TEXT,
    exit_sound_attachment_id TEXT,
    -- The epoch of the account's DM vault: the times it was dropped, by a password changed or
    -- set anew (crate::accounts).
    vault_epoch INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS "session" (
    id TEXT PRIMARY KEY,
    userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    token TEXT UNIQUE NOT NULL,
    expiresAt TEXT NOT NULL,
    ipAddress TEXT,
    userAgent TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    -- The DM computer (docs/E2EE.md, "Computers") this session belongs to, once its app says.
    dm_device_id TEXT,
    -- 1 once the session proved the account's password: made by signing in with it or by choosing
    -- it, or it confirmed with it since (routes::auth::password).
    password_proven INTEGER NOT NULL DEFAULT 0
);

-- Each account's password, as crate::accounts keeps it: never the password, nor a key that opens
-- the vault.
CREATE TABLE IF NOT EXISTS "credentials" (
    user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
    verifier TEXT NOT NULL,
    salt TEXT NOT NULL,
    kdf_m INTEGER NOT NULL,
    kdf_t INTEGER NOT NULL,
    kdf_p INTEGER NOT NULL,
    dm_vault TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- One-use codes: invites and password resets (crate::account_codes).
CREATE TABLE IF NOT EXISTS "account_codes" (
    id TEXT PRIMARY KEY,
    hash TEXT UNIQUE NOT NULL,
    -- "invite" or "reset".
    kind TEXT NOT NULL,
    -- The server it is listed in, and an invite joins. NULL for the code that founds the first.
    server_id TEXT REFERENCES "servers"(id) ON DELETE CASCADE,
    -- Whose password a reset sets.
    user_id TEXT REFERENCES "user"(id) ON DELETE CASCADE,
    note TEXT,
    -- NULL for the server's own.
    created_by TEXT REFERENCES "user"(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    used_by TEXT REFERENCES "user"(id) ON DELETE SET NULL
);

-- Secrets the server makes for itself, kept here so every copy of the database has them.
CREATE TABLE IF NOT EXISTS "server_secrets" (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- Unused since accounts are Flux's own. Kept as older databases have it.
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
    -- Unused since invite codes went (the one server gets 'none'). SQLite
    -- cannot drop a UNIQUE column in place, so it stays.
    invite_code TEXT UNIQUE NOT NULL,
    created_at TEXT NOT NULL,
    -- Old threads are archived and empty ones deleted on their own (crate::threads::clean_up).
    thread_cleanup INTEGER NOT NULL DEFAULT 1,
    -- The voice server its calls go on unless a channel has its own choice: an id of
    -- crate::voice_servers, or NULL for the first. The same for the server its rooms' music
    -- comes from (crate::music::remote), and the one that sends the uploads people open
    -- (routes::files::servers).
    voice_server TEXT,
    music_server TEXT,
    file_server TEXT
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
    is_locked INTEGER NOT NULL DEFAULT 0,
    -- The voice server admins chose for its calls (NULL: the community's default), and the one its
    -- latest call was placed on (crate::voice_servers).
    voice_server TEXT,
    voice_on TEXT,
    -- The server admins chose for its music (NULL: the community's default).
    music_server TEXT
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
    suppress_embeds INTEGER NOT NULL DEFAULT 0,
    -- Pins: when and by which admin, NULL while it is not pinned.
    pinned_at TEXT,
    pinned_by TEXT REFERENCES "user"(id),
    -- A forward: JSON of the original as it was (models::Forward), NULL for other messages.
    forward TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_channel_time ON messages(channel_id, created_at);
-- Server search returns the newest matches: one sender's (from:), and for filters
-- without an index of their own (has:, before:, after:) the newest messages overall.
CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(sender_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_time ON messages(created_at);

CREATE TABLE IF NOT EXISTS "memberships" (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    server_id TEXT NOT NULL REFERENCES "servers"(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member',
    joined_at TEXT NOT NULL,
    role_updated_at TEXT,
    -- Server mute and deafen (voice_moderation.rs), until a moderator lifts them.
    voice_muted INTEGER NOT NULL DEFAULT 0,
    voice_deafened INTEGER NOT NULL DEFAULT 0,
    -- What the server calls them instead of their username (routes::servers::set_nickname).
    nickname TEXT,
    PRIMARY KEY (user_id, server_id)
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
    created_at TEXT NOT NULL,
    -- Sent by a sign-in that isn't one of the account's computers after it set up its DM keys: an
    -- old app (0.6), which seals with a key nobody can open it with (docs/E2EE.md).
    from_old_app INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_dm_messages_channel_time ON dm_messages(dm_channel_id, created_at);

-- DM keys (docs/E2EE.md, "Direct messages"). Every DM public key each user has uploaded, never
-- deleted: reading an older message takes the key it was sent with.
CREATE TABLE IF NOT EXISTS "dm_public_keys" (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    public_key TEXT NOT NULL,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    PRIMARY KEY (user_id, public_key)
);

-- Each account's DM key ring, sealed by its apps with a backup key the server never sees.
-- public_key is the ring's current key, sealed_key the backup key sealed with a key from the
-- account's vault (in 0.7, by the recovery key), device_keys the backup key sealed for each of
-- the account's computers (JSON object), writer the computer that wrote the version and
-- signature its signature over it (the apps check both). Versions count up from 1. The newest
-- eight are kept, and each computer's newest (routes::keys, prune_versions).
CREATE TABLE IF NOT EXISTS "dm_key_backups" (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    public_key TEXT NOT NULL,
    sealed_key TEXT NOT NULL,
    device_keys TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    writer TEXT,
    signature TEXT,
    -- SHA-256 (base64) of a key made from this version's backup key: the next write shows that key
    -- (routes::keys put_backup), so only a holder of the backup key writes.
    write_verifier TEXT,
    PRIMARY KEY (user_id, version)
);

-- When each of an account's computers last started. Their names and keys are in the ring.
CREATE TABLE IF NOT EXISTS "dm_devices" (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    -- The computer's signing key (base64 JWK), from the first session that claimed its id with it:
    -- any other session must prove it holds it (routes::keys touch_device).
    signing_key TEXT,
    PRIMARY KEY (user_id, id)
);

-- Computers removed from an account: their sessions were signed out, and no session may
-- claim them again.
CREATE TABLE IF NOT EXISTS "dm_removed_devices" (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    removed_at TEXT NOT NULL,
    PRIMARY KEY (user_id, device_id)
);

-- Earlier conversation keys that one person in a DM re-shared with the other after the
-- other's key changed, sealed under their current conversation key.
CREATE TABLE IF NOT EXISTS "dm_key_shares" (
    id TEXT PRIMARY KEY,
    dm_channel_id TEXT NOT NULL REFERENCES "dm_channels"(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    recipient_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dm_key_shares_recipient ON dm_key_shares(recipient_id, dm_channel_id);

-- Read state (src/read_states.rs): how far each person has read each text channel and DM.
-- channel_id is either kind of channel's id, so no foreign key reaches it. Acks move a read point
-- forward only.
CREATE TABLE IF NOT EXISTS "read_states" (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL,
    last_read_at TEXT NOT NULL,
    last_read_message_id TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, channel_id)
);

-- When each person's read state began (the first time it was asked for or written): a channel
-- with no read point reads as read up to it.
CREATE TABLE IF NOT EXISTS "read_baselines" (
    user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
    at TEXT NOT NULL
);

-- Each person's notification settings (src/notification_settings.rs): the desktop's notification
-- store as JSON, the whole document at once.
CREATE TABLE IF NOT EXISTS "notification_settings" (
    user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
    settings TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- The iPhone app's APNs device tokens (src/push/), each bound to the session that registered it:
-- signing out, or the session ending and being pruned, takes the device with it.
CREATE TABLE IF NOT EXISTS "push_devices" (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES "session"(id) ON DELETE CASCADE,
    environment TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    -- The badge the phone was last given (by a push, or by asking for it), so a read elsewhere
    -- pushes it only a change. NULL until then.
    badge INTEGER
);
CREATE INDEX IF NOT EXISTS idx_push_devices_user ON push_devices(user_id);
CREATE INDEX IF NOT EXISTS idx_push_devices_session ON push_devices(session_id);

CREATE TABLE IF NOT EXISTS "attachments" (
    id TEXT PRIMARY KEY,
    message_id TEXT REFERENCES "messages"(id) ON DELETE CASCADE,
    uploader_id TEXT NOT NULL REFERENCES "user"(id),
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    -- The pixel size of an image as shown (EXIF orientation applied), so clients can lay it out
    -- before it loads. NULL for anything else, or an image the server cannot read.
    width INTEGER,
    height INTEGER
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
-- The server's emoji list comes out in upload order straight from this index. Sorted
-- instead, its rows (each with the uploader's avatar) spilled to temporary files.
CREATE INDEX IF NOT EXISTS idx_custom_emojis_server_time ON custom_emojis(server_id, created_at);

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

-- Each voice room's music: its queue and timeline as JSON (crate::music::room). Goes with
-- the channel.
CREATE TABLE IF NOT EXISTS "music_rooms" (
    channel_id TEXT PRIMARY KEY REFERENCES "channels"(id) ON DELETE CASCADE,
    state TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- Each track's loudness as the server measured it for volume matching (crate::music::loudness):
-- EBU R128 integrated loudness (LUFS) and true peak (dBTP), once per library item ('library', its
-- Jellyfin id) or YouTube video ('youtube', its video id).
CREATE TABLE IF NOT EXISTS "music_loudness" (
    source TEXT NOT NULL,
    source_id TEXT NOT NULL,
    integrated REAL NOT NULL,
    true_peak REAL NOT NULL,
    measured_at TEXT NOT NULL,
    PRIMARY KEY (source, source_id)
);

-- Polls (crate::polls), in channels only: the message's content is the question. answers is a
-- JSON array of the answer texts, multi allows more than one answer each. ends_at is when it
-- closes on its own, ended_at when it closed (on time, or ended early by its author or an admin).
CREATE TABLE IF NOT EXISTS "polls" (
    message_id TEXT PRIMARY KEY REFERENCES "messages"(id) ON DELETE CASCADE,
    question TEXT NOT NULL,
    answers TEXT NOT NULL,
    multi INTEGER NOT NULL DEFAULT 0,
    ends_at TEXT NOT NULL,
    ended_at TEXT
);

-- One row per answer a voter chose (one for a single-choice poll), by index into the answers.
CREATE TABLE IF NOT EXISTS "poll_votes" (
    message_id TEXT NOT NULL REFERENCES "polls"(message_id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    answer INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (message_id, user_id, answer)
);

-- Stickers: each server's set (routes::stickers), uploaded by its admins. Each is an image upload,
-- PNG (APNG too), GIF or WebP judged by its bytes, with the type and pixel size read from them.
-- Names are unique in a server whatever their case. Listed in upload order.
CREATE TABLE IF NOT EXISTS "stickers" (
    id TEXT PRIMARY KEY,
    server_id TEXT NOT NULL REFERENCES "servers"(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    attachment_id TEXT NOT NULL REFERENCES "attachments"(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    uploader_id TEXT NOT NULL REFERENCES "user"(id),
    created_at TEXT NOT NULL,
    UNIQUE(server_id, name COLLATE NOCASE)
);
CREATE INDEX IF NOT EXISTS idx_stickers_server_time ON stickers(server_id, created_at);

-- GIF favorites (crate::gifs): each person's, as the provider's id only (KLIPY's slug), looked up
-- again to show them, newest first.
CREATE TABLE IF NOT EXISTS "gif_favorites" (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    gif_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, provider, gif_id)
);

-- Threads (crate::threads): a thread is a channel of type 'thread' whose parent_id is the text
-- channel it started in. This says what it started from and how busy it is: the count and the
-- last message time change in the same write as each message, and archived_at is set by the
-- archive sweep after a while without one (cleared by the next message).
CREATE TABLE IF NOT EXISTS "threads" (
    channel_id TEXT PRIMARY KEY REFERENCES "channels"(id) ON DELETE CASCADE,
    parent_channel_id TEXT NOT NULL REFERENCES "channels"(id) ON DELETE CASCADE,
    starter_message_id TEXT UNIQUE REFERENCES "messages"(id) ON DELETE SET NULL,
    creator_id TEXT NOT NULL REFERENCES "user"(id),
    created_at TEXT NOT NULL,
    last_message_at TEXT NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0,
    archived_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_threads_parent ON threads(parent_channel_id);
-- The archive sweep starts at the active threads that have been quiet longest.
CREATE INDEX IF NOT EXISTS idx_threads_activity ON threads(archived_at, last_message_at);

-- Who follows each thread: whoever started it or posted in it, and whoever chose to.
CREATE TABLE IF NOT EXISTS "thread_members" (
    thread_id TEXT NOT NULL REFERENCES "threads"(channel_id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    joined_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, user_id)
);

-- The audit log: what the owner and admins did to a server (crate::audit). target_name is the
-- target's name at the time, so an entry still reads after a rename or a deletion, and details
-- is JSON (old and new values, say). created_at is UTC with microseconds, all one width, so text
-- order is time order. Entries older than 90 days are swept.
CREATE TABLE IF NOT EXISTS "audit_log" (
    id INTEGER PRIMARY KEY,
    server_id TEXT NOT NULL REFERENCES "servers"(id) ON DELETE CASCADE,
    actor_id TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT,
    target_name TEXT,
    details TEXT,
    created_at TEXT NOT NULL
);
-- A server's entries newest first: all of them, by who acted, and by action. Each index ends in
-- the row id, which orders entries made in the same instant. The sweep reads the first from each
-- server's oldest entry.
CREATE INDEX IF NOT EXISTS idx_audit_log_server_time ON audit_log(server_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_log_server_actor_time ON audit_log(server_id, actor_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_log_server_action_time ON audit_log(server_id, action, created_at);

-- The new computer ids each user claimed in the last day that the latest key backup version
-- didn't seal (routes::keys, touch_device), kept here so a restart doesn't forget them: by which
-- session (its id) and whether it had proved the password then. Sessions that hadn't share 10 a
-- day per user, and each that had has 10 of its own. Older ones are cleared as the user claims more.
CREATE TABLE IF NOT EXISTS "dm_device_claims" (
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    claimed_at TEXT NOT NULL,
    session_id TEXT,
    proven INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, device_id)
);

-- Unused: nothing reads or writes it any more. It held a setup code's approval for setting up
-- DM keys (the SHA-256 of a secret only the app that redeemed the code held, for the session the
-- code started), which the password replaced. Kept so the schema stays as databases
-- have it. Its rows go with their sessions.
CREATE TABLE IF NOT EXISTS "setup_passes" (
    session_id TEXT PRIMARY KEY REFERENCES "session"(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    pass_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL
);

-- The live copies (crate::live_copy). On main, which rows changed: triggers write it, only while
-- there are other servers to tell. key is a JSON array of the row's primary key. mark is random, so
-- a copy notices a log that isn't the one it was following.
CREATE TABLE IF NOT EXISTS "copy_log" (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    mark TEXT NOT NULL DEFAULT (lower(hex(randomblob(8)))),
    tbl TEXT NOT NULL,
    key TEXT NOT NULL
);

-- On a copy, the last entry of main's log it has. Empty on main, and before the first full copy.
CREATE TABLE IF NOT EXISTS "copy_position" (
    seq INTEGER NOT NULL,
    mark TEXT NOT NULL
)
