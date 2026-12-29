const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const db = require('./db');

const PORT = process.env.PORT || 4000;
const JWT_SECRET = process.env.JWT_SECRET || 'zchat-super-secret-key-2026';

const app = express();
app.use(cors());
app.use(express.json({ limit: '15mb' }));

const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
app.use('/uploads', express.static(uploadsDir));

const storage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, uploadsDir),
  filename: (_, file, cb) => {
    const ext = path.extname(file.originalname || '') || '.bin';
    cb(null, `${Date.now()}-${uuidv4().slice(0, 8)}${ext}`);
  }
});
const upload = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 } });

const DEFAULT_SETTINGS = {
  notifications: { messages: true, calls: true, sound: true, vibration: true },
  privacy: { showOnline: true, readReceipts: true, pinLock: false, pinCode: '' },
  appearance: { theme: 'neon-dark', bubbleStyle: 'gradient', chatBg: 'doodle' },
  language: 'en'
};

function sanitizeUser(u) {
  if (!u) return null;
  let settings = DEFAULT_SETTINGS;
  try {
    settings = { ...DEFAULT_SETTINGS, ...JSON.parse(u.settings_json || '{}') };
  } catch {}
  return {
    id: u.id,
    name: u.name,
    username: u.username,
    email: u.email,
    avatar: u.avatar,
    bio: u.bio,
    status: u.status,
    last_seen: u.last_seen,
    settings
  };
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(decoded.userId);
    if (!user) return res.status(401).json({ error: 'User not found' });
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
}

function bootstrapNewUserChats(userId, userName) {
  // Add user to Z Chat Community
  db.prepare(`
    INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, role, unread_count)
    VALUES ('zchat-community', ?, 'member', 1)
  `).run(userId);

  // Create direct welcome chat with Z-AI Assistant
  const convId = `ai-${userId}`;
  const exists = db.prepare('SELECT id FROM conversations WHERE id = ?').get(convId);
  if (!exists) {
    db.prepare(`INSERT INTO conversations (id, type, created_by) VALUES (?, 'direct', 'z-ai-assistant')`).run(convId);
    db.prepare(`INSERT INTO conversation_members (conversation_id, user_id, unread_count) VALUES (?, ?, 1)`).run(convId, userId);
    db.prepare(`INSERT INTO conversation_members (conversation_id, user_id, unread_count) VALUES (?, 'z-ai-assistant', 0)`).run(convId);
    db.prepare(`
      INSERT INTO messages (id, conversation_id, sender_id, type, content, status)
      VALUES (?, ?, 'z-ai-assistant', 'text', ?, 'delivered')
    `).run(
      uuidv4(),
      convId,
      `Hey ${userName}! Welcome to Z Chat ⚡\nI'm Z-AI, your smart assistant. You can ask me anything, or search for friends by their @username using the + button!`
    );
  }
}

// Health check
app.get('/api/health', (_, res) => res.json({ ok: true, app: 'Z Chat Server', version: '1.0.0' }));

// Register
app.post('/api/auth/register', (req, res) => {
  try {
    let { name, username, email, password } = req.body;
    if (!name || !username || !password) {
      return res.status(400).json({ error: 'Name, username, and password are required' });
    }
    username = username.trim().toLowerCase().replace(/^@/, '').replace(/[^a-z0-9_]/g, '');
    if (username.length < 3) {
      return res.status(400).json({ error: 'Username must be at least 3 characters (letters, numbers, _)' });
    }
    email = email ? email.trim().toLowerCase() : `${username}@zchat.local`;

    const existing = db.prepare('SELECT id FROM users WHERE username = ? OR email = ?').get(username, email);
    if (existing) {
      return res.status(409).json({ error: 'Username or email already taken' });
    }

    const id = uuidv4();
    const avatar = `https://api.dicebear.com/9.x/avataaars/png?seed=${encodeURIComponent(username)}&backgroundColor=7c3aed,4f46e5,06b6d4`;
    const hash = bcrypt.hashSync(password, 10);

    db.prepare(`
      INSERT INTO users (id, name, username, email, password_hash, avatar, status, last_seen, settings_json)
      VALUES (?, ?, ?, ?, ?, ?, 'online', datetime('now'), ?)
    `).run(id, name.trim(), username, email, hash, avatar, JSON.stringify(DEFAULT_SETTINGS));

    bootstrapNewUserChats(id, name.trim());

    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    const token = jwt.sign({ userId: id }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, user: sanitizeUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Login
app.post('/api/auth/login', (req, res) => {
  try {
    const { identifier, password } = req.body;
    if (!identifier || !password) {
      return res.status(400).json({ error: 'Username/email and password are required' });
    }
    const clean = identifier.trim().toLowerCase().replace(/^@/, '');
    const user = db.prepare('SELECT * FROM users WHERE username = ? OR email = ?').get(clean, clean);
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    db.prepare(`UPDATE users SET status = 'online', last_seen = datetime('now') WHERE id = ?`).run(user.id);
    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, user: sanitizeUser(updated) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Quick Social / OAuth Sign-In (Google / Apple flow)
app.post('/api/auth/social', (req, res) => {
  try {
    const { provider, name, email } = req.body;
    const cleanEmail = (email || `${provider}_user_${Date.now().toString().slice(-4)}@zchat.app`).toLowerCase();
    let user = db.prepare('SELECT * FROM users WHERE email = ?').get(cleanEmail);
    if (!user) {
      const id = uuidv4();
      const displayName = name || (provider === 'apple' ? 'Apple User' : 'Google User');
      const baseUsername = cleanEmail.split('@')[0].replace(/[^a-z0-9_]/g, '').slice(0, 14) || 'zuser';
      const username = `${baseUsername}_${Math.floor(100 + Math.random() * 899)}`;
      const avatar = `https://api.dicebear.com/9.x/avataaars/png?seed=${encodeURIComponent(username)}&backgroundColor=7c3aed,06b6d4`;
      db.prepare(`
        INSERT INTO users (id, name, username, email, password_hash, avatar, status, last_seen, settings_json)
        VALUES (?, ?, ?, ?, ?, ?, 'online', datetime('now'), ?)
      `).run(id, displayName, username, cleanEmail, bcrypt.hashSync(uuidv4(), 8), avatar, JSON.stringify(DEFAULT_SETTINGS));
      bootstrapNewUserChats(id, displayName);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    } else {
      db.prepare(`UPDATE users SET status = 'online', last_seen = datetime('now') WHERE id = ?`).run(user.id);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    }
    const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, user: sanitizeUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get current user
app.get('/api/me', authMiddleware, (req, res) => {
  res.json({ user: sanitizeUser(req.user) });
});

// Update profile & settings
app.put('/api/me', authMiddleware, (req, res) => {
  try {
    const { name, username, bio, avatar, status, settings } = req.body;
    let nextUsername = req.user.username;
    if (username && username.trim().toLowerCase().replace(/^@/, '') !== req.user.username) {
      const candidate = username.trim().toLowerCase().replace(/^@/, '').replace(/[^a-z0-9_]/g, '');
      if (candidate.length < 3) return res.status(400).json({ error: 'Username too short' });
      const taken = db.prepare('SELECT id FROM users WHERE username = ? AND id != ?').get(candidate, req.user.id);
      if (taken) return res.status(409).json({ error: 'Username already taken' });
      nextUsername = candidate;
    }

    let currentSettings = DEFAULT_SETTINGS;
    try { currentSettings = { ...DEFAULT_SETTINGS, ...JSON.parse(req.user.settings_json || '{}') }; } catch {}
    const mergedSettings = settings ? {
      notifications: { ...currentSettings.notifications, ...(settings.notifications || {}) },
      privacy: { ...currentSettings.privacy, ...(settings.privacy || {}) },
      appearance: { ...currentSettings.appearance, ...(settings.appearance || {}) },
      language: settings.language || currentSettings.language
    } : currentSettings;

    db.prepare(`
      UPDATE users
      SET name = ?, username = ?, bio = ?, avatar = ?, status = ?, settings_json = ?
      WHERE id = ?
    `).run(
      name !== undefined ? name.trim() : req.user.name,
      nextUsername,
      bio !== undefined ? bio : req.user.bio,
      avatar !== undefined ? avatar : req.user.avatar,
      status !== undefined ? status : req.user.status,
      JSON.stringify(mergedSettings),
      req.user.id
    );

    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    io.emit('user:status', { userId: updated.id, status: updated.status, name: updated.name, avatar: updated.avatar });
    res.json({ user: sanitizeUser(updated) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Search users by @username or name
app.get('/api/users/search', authMiddleware, (req, res) => {
  const q = (req.query.q || '').trim().toLowerCase().replace(/^@/, '');
  let rows;
  if (!q) {
    rows = db.prepare('SELECT * FROM users WHERE id != ? ORDER BY created_at DESC LIMIT 30').all(req.user.id);
  } else {
    rows = db.prepare(`
      SELECT * FROM users
      WHERE id != ? AND (LOWER(username) LIKE ? OR LOWER(name) LIKE ?)
      LIMIT 30
    `).all(req.user.id, `%${q}%`, `%${q}%`);
  }
  res.json({ users: rows.map(sanitizeUser) });
});

// Helper to get enriched conversations for a user
function getUserConversations(userId) {
  const convs = db.prepare(`
    SELECT c.*, cm.unread_count, cm.pinned, cm.muted
    FROM conversations c
    JOIN conversation_members cm ON cm.conversation_id = c.id
    WHERE cm.user_id = ?
  `).all(userId);

  return convs.map((c) => {
    const members = db.prepare(`
      SELECT u.id, u.name, u.username, u.avatar, u.status, u.last_seen, cm.role
      FROM conversation_members cm
      JOIN users u ON u.id = cm.user_id
      WHERE cm.conversation_id = ?
    `).all(c.id);

    const lastMsg = db.prepare(`
      SELECT m.*, u.name as sender_name
      FROM messages m
      JOIN users u ON u.id = m.sender_id
      WHERE m.conversation_id = ?
      ORDER BY m.created_at DESC, m.rowid DESC
      LIMIT 1
    `).get(c.id);

    const otherUser = c.type === 'direct' ? members.find((m) => m.id !== userId) || members[0] : null;
    return {
      id: c.id,
      type: c.type,
      name: c.type === 'direct' ? (otherUser?.name || 'Chat') : c.name,
      username: c.type === 'direct' ? otherUser?.username : null,
      avatar: c.type === 'direct' ? otherUser?.avatar : c.avatar,
      otherStatus: c.type === 'direct' ? (otherUser?.status || 'offline') : 'online',
      otherUserId: otherUser?.id || null,
      unreadCount: c.unread_count || 0,
      pinned: !!c.pinned,
      muted: !!c.muted,
      disappearingTtl: c.disappearing_ttl || 0,
      members,
      lastMessage: lastMsg ? {
        id: lastMsg.id,
        content: lastMsg.content,
        type: lastMsg.type,
        senderId: lastMsg.sender_id,
        senderName: lastMsg.sender_name,
        status: lastMsg.status,
        createdAt: lastMsg.created_at
      } : null
    };
  }).sort((a, b) => {
    const ta = a.lastMessage?.createdAt || '';
    const tb = b.lastMessage?.createdAt || '';
    return tb.localeCompare(ta);
  });
}

// List conversations
app.get('/api/conversations', authMiddleware, (req, res) => {
  res.json({ conversations: getUserConversations(req.user.id) });
});

// Create or get direct conversation
app.post('/api/conversations/direct', authMiddleware, (req, res) => {
  const { targetUserId } = req.body;
  if (!targetUserId) return res.status(400).json({ error: 'targetUserId required' });
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId);
  if (!target) return res.status(404).json({ error: 'User not found' });

  const existing = db.prepare(`
    SELECT c.id FROM conversations c
    JOIN conversation_members m1 ON m1.conversation_id = c.id AND m1.user_id = ?
    JOIN conversation_members m2 ON m2.conversation_id = c.id AND m2.user_id = ?
    WHERE c.type = 'direct'
    LIMIT 1
  `).get(req.user.id, targetUserId);

  if (existing) {
    const all = getUserConversations(req.user.id);
    return res.json({ conversation: all.find((c) => c.id === existing.id) });
  }

  const convId = uuidv4();
  db.prepare(`INSERT INTO conversations (id, type, created_by) VALUES (?, 'direct', ?)`).run(convId, req.user.id);
  db.prepare(`INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)`).run(convId, req.user.id);
  db.prepare(`INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)`).run(convId, targetUserId);

  // Join online sockets to the room
  joinUserSocketsToRoom(req.user.id, convId);
  joinUserSocketsToRoom(targetUserId, convId);

  const all = getUserConversations(req.user.id);
  const created = all.find((c) => c.id === convId);
  io.to(`user:${targetUserId}`).emit('conversation:new', { conversationId: convId });
  res.json({ conversation: created });
});

// Create group conversation
app.post('/api/conversations/group', authMiddleware, (req, res) => {
  const { name, memberIds } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Group name required' });
  const convId = uuidv4();
  const avatar = `https://api.dicebear.com/9.x/shapes/png?seed=${encodeURIComponent(name.trim())}&backgroundColor=7c3aed,4f46e5,06b6d4`;

  db.prepare(`INSERT INTO conversations (id, type, name, avatar, created_by) VALUES (?, 'group', ?, ?, ?)`).run(
    convId, name.trim(), avatar, req.user.id
  );
  db.prepare(`INSERT INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, 'admin')`).run(convId, req.user.id);

  const uniqueMembers = Array.from(new Set(Array.isArray(memberIds) ? memberIds : [])).filter((id) => id !== req.user.id);
  for (const mId of uniqueMembers) {
    db.prepare(`INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, 'member')`).run(convId, mId);
    joinUserSocketsToRoom(mId, convId);
    io.to(`user:${mId}`).emit('conversation:new', { conversationId: convId });
  }
  joinUserSocketsToRoom(req.user.id, convId);

  db.prepare(`
    INSERT INTO messages (id, conversation_id, sender_id, type, content, status)
    VALUES (?, ?, ?, 'system', ?, 'read')
  `).run(uuidv4(), convId, req.user.id, `${req.user.name} created the group "${name.trim()}"`);

  const all = getUserConversations(req.user.id);
  res.json({ conversation: all.find((c) => c.id === convId) });
});

// Format message row
function formatMessage(m) {
  let replyTo = null;
  if (m.reply_to_id) {
    const rm = db.prepare(`
      SELECT msg.id, msg.content, msg.type, u.name as sender_name
      FROM messages msg JOIN users u ON u.id = msg.sender_id
      WHERE msg.id = ?
    `).get(m.reply_to_id);
    if (rm) replyTo = { id: rm.id, content: rm.content, type: rm.type, senderName: rm.sender_name };
  }
  let reactions = {};
  try { reactions = JSON.parse(m.reactions_json || '{}'); } catch {}
  return {
    id: m.id,
    conversationId: m.conversation_id,
    senderId: m.sender_id,
    senderName: m.sender_name,
    senderAvatar: m.sender_avatar,
    type: m.type,
    content: m.content,
    mediaUrl: m.media_url,
    durationSec: m.duration_sec || 0,
    replyTo,
    reactions,
    status: m.status,
    isEdited: !!m.is_edited,
    isPinned: !!m.is_pinned,
    createdAt: m.created_at
  };
}

// Get messages for a conversation
app.get('/api/conversations/:id/messages', authMiddleware, (req, res) => {
  const convId = req.params.id;
  const member = db.prepare('SELECT * FROM conversation_members WHERE conversation_id = ? AND user_id = ?').get(convId, req.user.id);
  if (!member) return res.status(403).json({ error: 'Not a member of this conversation' });

  const rows = db.prepare(`
    SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
    FROM messages m
    JOIN users u ON u.id = m.sender_id
    WHERE m.conversation_id = ?
    ORDER BY m.created_at ASC, m.rowid ASC
    LIMIT 200
  `).all(convId);

  res.json({ messages: rows.map(formatMessage) });
});

// File / Image / Voice upload
app.post('/api/upload', authMiddleware, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  res.json({
    url: `${baseUrl}/uploads/${req.file.filename}`,
    filename: req.file.originalname,
    mimetype: req.file.mimetype,
    size: req.file.size
  });
});

// Calls history
app.get('/api/calls', authMiddleware, (req, res) => {
  const rows = db.prepare(`
    SELECT c.*,
      caller.name as caller_name, caller.avatar as caller_avatar,
      receiver.name as receiver_name, receiver.avatar as receiver_avatar
    FROM calls c
    LEFT JOIN users caller ON caller.id = c.caller_id
    LEFT JOIN users receiver ON receiver.id = c.receiver_id
    WHERE c.caller_id = ? OR c.receiver_id = ?
    ORDER BY c.created_at DESC
    LIMIT 50
  `).all(req.user.id, req.user.id);
  res.json({ calls: rows });
});

app.post('/api/calls', authMiddleware, (req, res) => {
  const { receiverId, conversationId, callType, status, durationSec } = req.body;
  const id = uuidv4();
  db.prepare(`
    INSERT INTO calls (id, caller_id, receiver_id, conversation_id, call_type, status, duration_sec)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, req.user.id, receiverId || null, conversationId || null, callType || 'audio', status || 'completed', durationSec || 0);
  const created = db.prepare('SELECT * FROM calls WHERE id = ?').get(id);
  res.json({ call: created });
});

// Stories / Discover
app.get('/api/stories', authMiddleware, (req, res) => {
  const rows = db.prepare(`
    SELECT s.*, u.name as user_name, u.username, u.avatar as user_avatar
    FROM stories s
    JOIN users u ON u.id = s.user_id
    ORDER BY s.created_at DESC
    LIMIT 40
  `).all();
  res.json({ stories: rows });
});

app.post('/api/stories', authMiddleware, (req, res) => {
  const { content, bgGradient } = req.body;
  if (!content || !content.trim()) return res.status(400).json({ error: 'Story content required' });
  const id = uuidv4();
  db.prepare(`INSERT INTO stories (id, user_id, content, bg_gradient) VALUES (?, ?, ?, ?)`).run(
    id, req.user.id, content.trim(), bgGradient || 'purple-blue'
  );
  const row = db.prepare(`
    SELECT s.*, u.name as user_name, u.username, u.avatar as user_avatar
    FROM stories s JOIN users u ON u.id = s.user_id WHERE s.id = ?
  `).get(id);
  io.emit('story:new', row);
  res.json({ story: row });
});

// Smart Z-AI Helper
function generateSmartReply(promptText, conversationId) {
  const text = (promptText || '').toLowerCase();
  if (text.includes('summarize') || text.includes('تلخيص') || text.includes('لخص')) {
    const recent = db.prepare(`
      SELECT u.name, m.content FROM messages m
      JOIN users u ON u.id = m.sender_id
      WHERE m.conversation_id = ? AND m.type = 'text'
      ORDER BY m.created_at DESC LIMIT 6
    `).all(conversationId);
    if (recent.length <= 1) return 'No recent messages to summarize yet! Start chatting and I can summarize anytime. ⚡';
    const bullets = recent.reverse().map((r) => `• ${r.name}: ${r.content}`).join('\n');
    return `Here is a quick summary of the latest messages:\n${bullets}`;
  }
  if (text.includes('سلام') || text.includes('مرحبا') || text.includes('اهلا') || text.includes('ازيك')) {
    return 'أهلاً بك في Z Chat! ⚡ أنا مساعدك الذكي Z-AI. أقدر أساعدك في صياغة الردود، ترجمة الرسائل، أو تلخيص أي محادثة. تحب نعمل إيه النهاردة؟';
  }
  if (text.includes('hello') || text.includes('hi') || text.includes('hey')) {
    return 'Hey there! ⚡ I am Z-AI. Ask me to draft a reply, translate a message, or summarize your chat anytime!';
  }
  if (text.includes('translate') || text.includes('ترجم')) {
    return 'Sure! Just paste the message you want translated and tell me the target language (Arabic / English / etc.). ⚡';
  }
  return `Z-AI ⚡: Got it! "${promptText.slice(0, 80)}" — You can also tap any message in your chats to reply, react with emojis, or pin important notes.`;
}

app.post('/api/ai/suggest', authMiddleware, (req, res) => {
  const { conversationId } = req.body;
  const last = db.prepare(`
    SELECT content FROM messages WHERE conversation_id = ? AND sender_id != ? AND type = 'text'
    ORDER BY created_at DESC LIMIT 1
  `).get(conversationId, req.user.id);
  const txt = (last?.content || '').toLowerCase();
  const isArabic = /[\u0600-\u06FF]/.test(txt);
  const suggestions = isArabic
    ? ['تمام جداً 👍', 'هرد عليك كمان شوية ⚡', 'فكرة ممتازة! ❤️']
    : ['Sounds great! 👍', 'On it, give me a minute ⚡', 'Let’s do it! 🚀'];
  res.json({ suggestions });
});

// Socket.io Real-Time Engine
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

const userSockets = new Map(); // userId -> Set<socketId>

function joinUserSocketsToRoom(userId, room) {
  const sids = userSockets.get(userId);
  if (!sids) return;
  for (const sid of sids) {
    const s = io.sockets.sockets.get(sid);
    if (s) s.join(room);
  }
}

io.on('connection', (socket) => {
  let currentUserId = null;

  socket.on('auth', ({ token }) => {
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(decoded.userId);
      if (!user) return;
      currentUserId = user.id;

      if (!userSockets.has(currentUserId)) userSockets.set(currentUserId, new Set());
      userSockets.get(currentUserId).add(socket.id);

      socket.join(`user:${currentUserId}`);
      const convs = db.prepare('SELECT conversation_id FROM conversation_members WHERE user_id = ?').all(currentUserId);
      for (const c of convs) socket.join(c.conversation_id);

      db.prepare(`UPDATE users SET status = 'online', last_seen = datetime('now') WHERE id = ?`).run(currentUserId);
      io.emit('user:status', { userId: currentUserId, status: 'online' });
      socket.emit('auth:ok', { userId: currentUserId });
    } catch {
      socket.emit('auth:error', { error: 'Invalid token' });
    }
  });

  socket.on('conversation:join', ({ conversationId }) => {
    if (conversationId) socket.join(conversationId);
  });

  socket.on('message:send', (payload, ack) => {
    if (!currentUserId) return;
    const { conversationId, type = 'text', content, mediaUrl, durationSec = 0, replyToId = null } = payload;
    const member = db.prepare('SELECT * FROM conversation_members WHERE conversation_id = ? AND user_id = ?').get(conversationId, currentUserId);
    if (!member) return;

    const msgId = uuidv4();
    db.prepare(`
      INSERT INTO messages (id, conversation_id, sender_id, type, content, media_url, duration_sec, reply_to_id, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'delivered')
    `).run(msgId, conversationId, currentUserId, type, content || '', mediaUrl || null, durationSec, replyToId);

    db.prepare(`
      UPDATE conversation_members
      SET unread_count = unread_count + 1
      WHERE conversation_id = ? AND user_id != ?
    `).run(conversationId, currentUserId);

    const row = db.prepare(`
      SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
      FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?
    `).get(msgId);

    const formatted = formatMessage(row);
    io.to(conversationId).emit('message:new', formatted);

    const otherMembers = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id != ?').all(conversationId, currentUserId);
    for (const om of otherMembers) {
      io.to(`user:${om.user_id}`).emit('conversation:updated', { conversationId });
    }

    if (typeof ack === 'function') ack({ ok: true, message: formatted });

    // Auto-reply if Z-AI Assistant is in this direct chat
    if (conversationId === `ai-${currentUserId}` && type === 'text') {
      setTimeout(() => {
        const aiText = generateSmartReply(content, conversationId);
        const aiMsgId = uuidv4();
        db.prepare(`
          INSERT INTO messages (id, conversation_id, sender_id, type, content, status)
          VALUES (?, ?, 'z-ai-assistant', 'text', ?, 'delivered')
        `).run(aiMsgId, conversationId, aiText);
        const aiRow = db.prepare(`
          SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
          FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?
        `).get(aiMsgId);
        io.to(conversationId).emit('message:new', formatMessage(aiRow));
      }, 450);
    }
  });

  socket.on('message:read', ({ conversationId }) => {
    if (!currentUserId || !conversationId) return;
    db.prepare(`UPDATE conversation_members SET unread_count = 0 WHERE conversation_id = ? AND user_id = ?`).run(conversationId, currentUserId);
    db.prepare(`UPDATE messages SET status = 'read' WHERE conversation_id = ? AND sender_id != ? AND status != 'read'`).run(conversationId, currentUserId);
    io.to(conversationId).emit('message:status', { conversationId, status: 'read', readBy: currentUserId });
  });

  socket.on('message:react', ({ messageId, emoji }) => {
    if (!currentUserId || !messageId || !emoji) return;
    const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    if (!msg) return;
    let reactions = {};
    try { reactions = JSON.parse(msg.reactions_json || '{}'); } catch {}
    const list = new Set(reactions[emoji] || []);
    if (list.has(currentUserId)) list.delete(currentUserId);
    else list.add(currentUserId);
    if (list.size === 0) delete reactions[emoji];
    else reactions[emoji] = Array.from(list);

    db.prepare('UPDATE messages SET reactions_json = ? WHERE id = ?').run(JSON.stringify(reactions), messageId);
    const updated = db.prepare(`
      SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
      FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?
    `).get(messageId);
    io.to(msg.conversation_id).emit('message:updated', formatMessage(updated));
  });

  socket.on('message:edit', ({ messageId, content }) => {
    if (!currentUserId || !messageId) return;
    const msg = db.prepare('SELECT * FROM messages WHERE id = ? AND sender_id = ?').get(messageId, currentUserId);
    if (!msg) return;
    db.prepare('UPDATE messages SET content = ?, is_edited = 1 WHERE id = ?').run(content, messageId);
    const updated = db.prepare(`
      SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
      FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?
    `).get(messageId);
    io.to(msg.conversation_id).emit('message:updated', formatMessage(updated));
  });

  socket.on('message:delete', ({ messageId }) => {
    if (!currentUserId || !messageId) return;
    const msg = db.prepare('SELECT * FROM messages WHERE id = ? AND sender_id = ?').get(messageId, currentUserId);
    if (!msg) return;
    db.prepare('DELETE FROM messages WHERE id = ?').run(messageId);
    io.to(msg.conversation_id).emit('message:deleted', { messageId, conversationId: msg.conversation_id });
  });

  socket.on('message:pin', ({ messageId }) => {
    if (!currentUserId || !messageId) return;
    const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    if (!msg) return;
    const nextPin = msg.is_pinned ? 0 : 1;
    db.prepare('UPDATE messages SET is_pinned = ? WHERE id = ?').run(nextPin, messageId);
    const updated = db.prepare(`
      SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
      FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?
    `).get(messageId);
    io.to(msg.conversation_id).emit('message:updated', formatMessage(updated));
  });

  socket.on('typing:start', ({ conversationId }) => {
    if (!currentUserId || !conversationId) return;
    const user = db.prepare('SELECT name FROM users WHERE id = ?').get(currentUserId);
    socket.to(conversationId).emit('typing:update', { conversationId, userId: currentUserId, name: user?.name, isTyping: true });
  });

  socket.on('typing:stop', ({ conversationId }) => {
    if (!currentUserId || !conversationId) return;
    socket.to(conversationId).emit('typing:update', { conversationId, userId: currentUserId, isTyping: false });
  });

  socket.on('disconnect', () => {
    if (!currentUserId) return;
    const set = userSockets.get(currentUserId);
    if (set) {
      set.delete(socket.id);
      if (set.size === 0) {
        userSockets.delete(currentUserId);
        db.prepare(`UPDATE users SET status = 'offline', last_seen = datetime('now') WHERE id = ?`).run(currentUserId);
        io.emit('user:status', { userId: currentUserId, status: 'offline' });
      }
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Z Chat Server running on http://0.0.0.0:${PORT}`);
});
