

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    username TEXT UNIQUE NOT NULL,
    email TEXT UNIQUE,
    password_hash TEXT,
    avatar TEXT,
    bio TEXT DEFAULT 'Chat Smarter... Together',
    status TEXT DEFAULT 'online',
    last_seen TEXT,
    settings_json TEXT DEFAULT '{}',
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL DEFAULT 'direct',
    name TEXT,
    avatar TEXT,
    created_by TEXT,
    disappearing_ttl INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS conversation_members (
    conversation_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT DEFAULT 'member',
    unread_count INTEGER DEFAULT 0,
    pinned INTEGER DEFAULT 0,
    muted INTEGER DEFAULT 0,
    PRIMARY KEY (conversation_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    type TEXT DEFAULT 'text',
    content TEXT,
    media_url TEXT,
    duration_sec INTEGER DEFAULT 0,
    reply_to_id TEXT,
    reactions_json TEXT DEFAULT '{}',
    status TEXT DEFAULT 'sent',
    is_edited INTEGER DEFAULT 0,
    is_pinned INTEGER DEFAULT 0,
    expires_at TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS calls (
    id TEXT PRIMARY KEY,
    caller_id TEXT NOT NULL,
    receiver_id TEXT,
    conversation_id TEXT,
    call_type TEXT DEFAULT 'audio',
    status TEXT DEFAULT 'completed',
    duration_sec INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS stories (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    content TEXT NOT NULL,
    bg_gradient TEXT DEFAULT 'purple-blue',
    created_at TEXT DEFAULT (datetime('now'))
  );

CREATE TABLE IF NOT EXISTS media_uploads (
  id TEXT PRIMARY KEY, filename TEXT NOT NULL, mimetype TEXT NOT NULL, size INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS media_chunks (
  upload_id TEXT NOT NULL, sequence INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (upload_id, sequence)
);
