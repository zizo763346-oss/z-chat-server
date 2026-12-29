const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');

const dbPath = path.join(__dirname, 'zchat.db');
const db = new DatabaseSync(dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;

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
`);

function seedDefaults() {
  const aiExists = db.prepare('SELECT id FROM users WHERE id = ?').get('z-ai-assistant');
  if (!aiExists) {
    const defaultSettings = JSON.stringify({
      notifications: { messages: true, calls: true, sound: true, vibration: true },
      privacy: { showOnline: true, readReceipts: true, pinLock: false, pinCode: '' },
      appearance: { theme: 'neon-dark', bubbleStyle: 'gradient', chatBg: 'doodle' },
      language: 'en'
    });
    db.prepare(`
      INSERT INTO users (id, name, username, email, password_hash, avatar, bio, status, last_seen, settings_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?)
    `).run(
      'z-ai-assistant',
      'Z-AI Assistant ⚡',
      'z_ai',
      'ai@zchat.app',
      bcrypt.hashSync('zchat-ai-internal', 8),
      'https://api.dicebear.com/9.x/bottts-neutral/png?seed=ZChatAI&backgroundColor=7c3aed',
      'Your smart Z Chat AI companion — ask me anything or summarize chats!',
      'online',
      defaultSettings
    );
  }

  // Seed a public community channel if none exists
  const globalGroup = db.prepare('SELECT id FROM conversations WHERE id = ?').get('zchat-community');
  if (!globalGroup) {
    db.prepare(`
      INSERT INTO conversations (id, type, name, avatar, created_by)
      VALUES (?, 'group', 'Z Chat Community ⚡', ?, 'z-ai-assistant')
    `).run(
      'zchat-community',
      'https://api.dicebear.com/9.x/shapes/png?seed=ZCommunity&backgroundColor=4f46e5'
    );
    db.prepare(`
      INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, role, unread_count)
      VALUES ('zchat-community', 'z-ai-assistant', 'admin', 0)
    `).run();
    db.prepare(`
      INSERT INTO messages (id, conversation_id, sender_id, type, content, status)
      VALUES (?, 'zchat-community', 'z-ai-assistant', 'text', 'Welcome to Z Chat Community! Say hello and connect with others using @username. ⚡', 'read')
    `).run(uuidv4());
  }
}

seedDefaults();

module.exports = db;
