const express = require('express');
const http = require('http');
const {
  Server
} = require('socket.io');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const {
  v4: uuidv4
} = require('uuid');
const db = require('./db');
const PORT = process.env.PORT || 4000;
const JWT_SECRET = process.env.JWT_SECRET || (process.env.NODE_ENV === 'production' ? '' : crypto.randomBytes(32).toString('hex'));
if (JWT_SECRET.length < 32) {
  throw new Error('Set JWT_SECRET to a random value of at least 32 characters.');
}
const app = express();
if (process.env.RENDER) app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({
  limit: '15mb'
}));
require('./media')(app, authMiddleware, db);

// Limit repeated authentication attempts on this single-instance server.
const authAttempts = new Map();
function limitAuth(req, res, next) {
  const now = Date.now();
  const key = req.ip;
  let entry = authAttempts.get(key);
  if (!entry || entry.reset <= now) {
    if (authAttempts.size >= 10000) {
      for (const [ip, value] of authAttempts) if (value.reset <= now) authAttempts.delete(ip);
      if (authAttempts.size >= 10000) return res.status(429).json({
        error: 'Try again later'
      });
    }
    entry = {
      count: 0,
      reset: now + 15 * 60 * 1000
    };
    authAttempts.set(key, entry);
  }
  if (++entry.count > 30) {
    res.setHeader('Retry-After', Math.ceil((entry.reset - now) / 1000));
    return res.status(429).json({
      error: 'Try again later'
    });
  }
  next();
}
const DEFAULT_SETTINGS = {
  notifications: {
    messages: true,
    calls: true,
    sound: true,
    vibration: true
  },
  privacy: {
    showOnline: true,
    readReceipts: true,
    pinLock: false,
    pinCode: ''
  },
  appearance: {
    theme: 'neon-dark',
    bubbleStyle: 'gradient',
    chatBg: 'doodle'
  },
  language: 'en'
};
function sanitizeUser(u) {
  if (!u) return null;
  let settings = DEFAULT_SETTINGS;
  try {
    settings = {
      ...DEFAULT_SETTINGS,
      ...JSON.parse(u.settings_json || '{}')
    };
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
async function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({
    error: 'Unauthorized'
  });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await db.get('SELECT * FROM users WHERE id = ?', decoded.userId);
    if (!user) return res.status(401).json({
      error: 'User not found'
    });
    req.user = user;
    next();
  } catch {
    return res.status(401).json({
      error: 'Invalid token'
    });
  }
}
async function bootstrapNewUserChats(userId, userName) {
  // Add user to Z Chat Community
  await db.run(`
    INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, role, unread_count)
    VALUES ('zchat-community', ?, 'member', 1)
  `, userId);

  // Create direct welcome chat with Z-AI Assistant
  const convId = `ai-${userId}`;
  const exists = await db.get('SELECT id FROM conversations WHERE id = ?', convId);
  if (!exists) {
    await db.run(`INSERT INTO conversations (id, type, created_by) VALUES (?, 'direct', 'z-ai-assistant')`, convId);
    await db.run(`INSERT INTO conversation_members (conversation_id, user_id, unread_count) VALUES (?, ?, 1)`, convId, userId);
    await db.run(`INSERT INTO conversation_members (conversation_id, user_id, unread_count) VALUES (?, 'z-ai-assistant', 0)`, convId);
    await db.run(`
      INSERT INTO messages (id, conversation_id, sender_id, type, content, status)
      VALUES (?, ?, 'z-ai-assistant', 'text', ?, 'delivered')
    `, uuidv4(), convId, `Hey ${userName}! Welcome to Z Chat ⚡\nI'm Z-AI, your smart assistant. You can ask me anything, or search for friends by their @username using the + button!`);
  }
}

// Health check
app.get('/api/health', (_, res) => res.json({
  ok: true,
  app: 'Z Chat Server',
  version: '1.0.0'
}));

// Register
app.post('/api/auth/register', limitAuth, async (req, res) => {
  try {
    let {
      name,
      username,
      email,
      password
    } = req.body;
    if (typeof name !== 'string' || typeof username !== 'string' || typeof password !== 'string' || email != null && typeof email !== 'string' || !name.trim() || !username.trim() || !password) {
      return res.status(400).json({
        error: 'Name, username, and password are required'
      });
    }
    if (password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({
        error: 'Password must be at least 8 characters and at most 72 bytes'
      });
    }
    username = username.trim().toLowerCase().replace(/^@/, '').replace(/[^a-z0-9_]/g, '');
    if (username.length < 3) {
      return res.status(400).json({
        error: 'Username must be at least 3 characters (letters, numbers, _)'
      });
    }
    email = email ? email.trim().toLowerCase() : `${username}@zchat.local`;
    const existing = await db.get('SELECT id FROM users WHERE username = ? OR email = ?', username, email);
    if (existing) {
      return res.status(409).json({
        error: 'Username or email already taken'
      });
    }
    const id = uuidv4();
    const avatar = `https://api.dicebear.com/9.x/avataaars/png?seed=${encodeURIComponent(username)}&backgroundColor=7c3aed,4f46e5,06b6d4`;
    const hash = bcrypt.hashSync(password, 10);
    await db.run(`
      INSERT INTO users (id, name, username, email, password_hash, avatar, status, last_seen, settings_json)
      VALUES (?, ?, ?, ?, ?, ?, 'online', datetime('now'), ?)
    `, id, name.trim(), username, email, hash, avatar, JSON.stringify(DEFAULT_SETTINGS));
    await bootstrapNewUserChats(id, name.trim());
    const user = await db.get('SELECT * FROM users WHERE id = ?', id);
    const token = jwt.sign({
      userId: id
    }, JWT_SECRET, {
      expiresIn: '30d'
    });
    res.json({
      token,
      user: sanitizeUser(user)
    });
  } catch (err) {
    res.status(500).json({
      error: err.message
    });
  }
});

// Login
app.post('/api/auth/login', limitAuth, async (req, res) => {
  try {
    const {
      identifier,
      password
    } = req.body;
    if (typeof identifier !== 'string' || typeof password !== 'string' || !identifier || !password) {
      return res.status(400).json({
        error: 'Username/email and password are required'
      });
    }
    const clean = identifier.trim().toLowerCase().replace(/^@/, '');
    const user = await db.get('SELECT * FROM users WHERE username = ? OR email = ?', clean, clean);
    if (!user || user.id === 'z-ai-assistant' || !bcrypt.compareSync(password, user.password_hash)) {
      return res.status(401).json({
        error: 'Invalid credentials'
      });
    }
    await db.run(`UPDATE users SET status = 'online', last_seen = datetime('now') WHERE id = ?`, user.id);
    const updated = await db.get('SELECT * FROM users WHERE id = ?', user.id);
    const token = jwt.sign({
      userId: user.id
    }, JWT_SECRET, {
      expiresIn: '30d'
    });
    res.json({
      token,
      user: sanitizeUser(updated)
    });
  } catch (err) {
    res.status(500).json({
      error: err.message
    });
  }
});

// Social sign-in requires verification of the provider's identity token.
app.post('/api/auth/social', (_, res) => {
  res.status(503).json({
    error: 'Social sign-in is unavailable until provider verification is configured'
  });
});

// Get current user
app.get('/api/me', authMiddleware, (req, res) => {
  res.json({
    user: sanitizeUser(req.user)
  });
});

// Update profile & settings
app.put('/api/me', authMiddleware, async (req, res) => {
  try {
    const {
      name,
      username,
      bio,
      avatar,
      status,
      settings
    } = req.body;
    let nextUsername = req.user.username;
    if (username && username.trim().toLowerCase().replace(/^@/, '') !== req.user.username) {
      const candidate = username.trim().toLowerCase().replace(/^@/, '').replace(/[^a-z0-9_]/g, '');
      if (candidate.length < 3) return res.status(400).json({
        error: 'Username too short'
      });
      const taken = await db.get('SELECT id FROM users WHERE username = ? AND id != ?', candidate, req.user.id);
      if (taken) return res.status(409).json({
        error: 'Username already taken'
      });
      nextUsername = candidate;
    }
    let currentSettings = DEFAULT_SETTINGS;
    try {
      currentSettings = {
        ...DEFAULT_SETTINGS,
        ...JSON.parse(req.user.settings_json || '{}')
      };
    } catch {}
    const mergedSettings = settings ? {
      notifications: {
        ...currentSettings.notifications,
        ...(settings.notifications || {})
      },
      privacy: {
        ...currentSettings.privacy,
        ...(settings.privacy || {})
      },
      appearance: {
        ...currentSettings.appearance,
        ...(settings.appearance || {})
      },
      language: settings.language || currentSettings.language
    } : currentSettings;
    await db.run(`
      UPDATE users
      SET name = ?, username = ?, bio = ?, avatar = ?, status = ?, settings_json = ?
      WHERE id = ?
    `, name !== undefined ? name.trim() : req.user.name, nextUsername, bio !== undefined ? bio : req.user.bio, avatar !== undefined ? avatar : req.user.avatar, status !== undefined ? status : req.user.status, JSON.stringify(mergedSettings), req.user.id);
    const updated = await db.get('SELECT * FROM users WHERE id = ?', req.user.id);
    io.to('authenticated').emit('user:status', {
      userId: updated.id,
      status: updated.status,
      name: updated.name,
      avatar: updated.avatar
    });
    res.json({
      user: sanitizeUser(updated)
    });
  } catch (err) {
    res.status(500).json({
      error: err.message
    });
  }
});

// Search users by @username or name
app.get('/api/users/search', authMiddleware, async (req, res) => {
  const q = (req.query.q || '').trim().toLowerCase().replace(/^@/, '');
  let rows;
  if (!q) {
    rows = await db.all('SELECT * FROM users WHERE id != ? ORDER BY created_at DESC LIMIT 30', req.user.id);
  } else {
    rows = await db.all(`
      SELECT * FROM users
      WHERE id != ? AND (LOWER(username) LIKE ? OR LOWER(name) LIKE ?)
      LIMIT 30
    `, req.user.id, `%${q}%`, `%${q}%`);
  }
  res.json({
    users: rows.map(({ id, name, username, avatar, bio, status, last_seen }) => ({ id, name, username, avatar, bio, status, last_seen }))
  });
});

// Helper to get enriched conversations for a user
async function getUserConversations(userId) {
  const convs = await db.all(`
    SELECT c.*, cm.unread_count, cm.pinned, cm.muted
    FROM conversations c
    JOIN conversation_members cm ON cm.conversation_id = c.id
    WHERE cm.user_id = ?
  `, userId);
  return (await Promise.all(convs.map(async c => {
    const members = await db.all(`
      SELECT u.id, u.name, u.username, u.avatar, u.status, u.last_seen, cm.role
      FROM conversation_members cm
      JOIN users u ON u.id = cm.user_id
      WHERE cm.conversation_id = ?
    `, c.id);
    const lastMsg = await db.get(`
      SELECT m.*, u.name as sender_name
      FROM messages m
      JOIN users u ON u.id = m.sender_id
      WHERE m.conversation_id = ?
      ORDER BY m.created_at DESC, m.rowid DESC
      LIMIT 1
    `, c.id);
    const otherUser = c.type === 'direct' ? members.find(m => m.id !== userId) || members[0] : null;
    return {
      id: c.id,
      type: c.type,
      name: c.type === 'direct' ? otherUser?.name || 'Chat' : c.name,
      username: c.type === 'direct' ? otherUser?.username : null,
      avatar: c.type === 'direct' ? otherUser?.avatar : c.avatar,
      otherStatus: c.type === 'direct' ? otherUser?.status || 'offline' : 'online',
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
  }))).sort((a, b) => {
    const ta = a.lastMessage?.createdAt || '';
    const tb = b.lastMessage?.createdAt || '';
    return tb.localeCompare(ta);
  });
}

// List conversations
app.get('/api/conversations', authMiddleware, async (req, res) => {
  res.json({
    conversations: await getUserConversations(req.user.id)
  });
});

// Create or get direct conversation
app.post('/api/conversations/direct', authMiddleware, async (req, res) => {
  const {
    targetUserId
  } = req.body;
  if (!targetUserId) return res.status(400).json({
    error: 'targetUserId required'
  });
  const target = await db.get('SELECT * FROM users WHERE id = ?', targetUserId);
  if (!target) return res.status(404).json({
    error: 'User not found'
  });
  const existing = await db.get(`
    SELECT c.id FROM conversations c
    JOIN conversation_members m1 ON m1.conversation_id = c.id AND m1.user_id = ?
    JOIN conversation_members m2 ON m2.conversation_id = c.id AND m2.user_id = ?
    WHERE c.type = 'direct'
    LIMIT 1
  `, req.user.id, targetUserId);
  if (existing) {
    const all = await getUserConversations(req.user.id);
    return res.json({
      conversation: all.find(c => c.id === existing.id)
    });
  }
  const convId = uuidv4();
  await db.run(`INSERT INTO conversations (id, type, created_by) VALUES (?, 'direct', ?)`, convId, req.user.id);
  await db.run(`INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)`, convId, req.user.id);
  await db.run(`INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)`, convId, targetUserId);

  // Join online sockets to the room
  joinUserSocketsToRoom(req.user.id, convId);
  joinUserSocketsToRoom(targetUserId, convId);
  const all = await getUserConversations(req.user.id);
  const created = all.find(c => c.id === convId);
  io.to(`user:${targetUserId}`).emit('conversation:new', {
    conversationId: convId
  });
  res.json({
    conversation: created
  });
});

// Create group conversation
app.post('/api/conversations/group', authMiddleware, async (req, res) => {
  const {
    name,
    memberIds
  } = req.body;
  if (!name || !name.trim()) return res.status(400).json({
    error: 'Group name required'
  });
  const convId = uuidv4();
  const avatar = `https://api.dicebear.com/9.x/shapes/png?seed=${encodeURIComponent(name.trim())}&backgroundColor=7c3aed,4f46e5,06b6d4`;
  await db.run(`INSERT INTO conversations (id, type, name, avatar, created_by) VALUES (?, 'group', ?, ?, ?)`, convId, name.trim(), avatar, req.user.id);
  await db.run(`INSERT INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, 'admin')`, convId, req.user.id);
  const uniqueMembers = Array.from(new Set(Array.isArray(memberIds) ? memberIds : [])).filter(id => id !== req.user.id);
  for (const mId of uniqueMembers) {
    await db.run(`INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, 'member')`, convId, mId);
    joinUserSocketsToRoom(mId, convId);
    io.to(`user:${mId}`).emit('conversation:new', {
      conversationId: convId
    });
  }
  joinUserSocketsToRoom(req.user.id, convId);
  await db.run(`
    INSERT INTO messages (id, conversation_id, sender_id, type, content, status)
    VALUES (?, ?, ?, 'system', ?, 'read')
  `, uuidv4(), convId, req.user.id, `${req.user.name} created the group "${name.trim()}"`);
  const all = await getUserConversations(req.user.id);
  res.json({
    conversation: all.find(c => c.id === convId)
  });
});

// Format message row
async function formatMessage(m) {
  let replyTo = null;
  if (m.reply_to_id) {
    const rm = await db.get(`
      SELECT msg.id, msg.content, msg.type, u.name as sender_name
      FROM messages msg JOIN users u ON u.id = msg.sender_id
      WHERE msg.id = ? AND msg.conversation_id = ?
    `, m.reply_to_id, m.conversation_id);
    if (rm) replyTo = {
      id: rm.id,
      content: rm.content,
      type: rm.type,
      senderName: rm.sender_name
    };
  }
  let reactions = {};
  try {
    reactions = JSON.parse(m.reactions_json || '{}');
  } catch {}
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
app.get('/api/conversations/:id/messages', authMiddleware, async (req, res) => {
  const convId = req.params.id;
  const member = await db.get('SELECT * FROM conversation_members WHERE conversation_id = ? AND user_id = ?', convId, req.user.id);
  if (!member) return res.status(403).json({
    error: 'Not a member of this conversation'
  });
  const rows = await db.all(`
    SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
    FROM messages m
    JOIN users u ON u.id = m.sender_id
    WHERE m.conversation_id = ?
    ORDER BY m.created_at ASC, m.rowid ASC
    LIMIT 200
  `, convId);
  res.json({
    messages: await Promise.all(rows.map(formatMessage))
  });
});

// Calls history
app.get('/api/calls', authMiddleware, async (req, res) => {
  const rows = await db.all(`
    SELECT c.*,
      caller.name as caller_name, caller.avatar as caller_avatar,
      receiver.name as receiver_name, receiver.avatar as receiver_avatar
    FROM calls c
    LEFT JOIN users caller ON caller.id = c.caller_id
    LEFT JOIN users receiver ON receiver.id = c.receiver_id
    WHERE c.caller_id = ? OR c.receiver_id = ?
    ORDER BY c.created_at DESC
    LIMIT 50
  `, req.user.id, req.user.id);
  res.json({
    calls: rows
  });
});
app.post('/api/calls', authMiddleware, async (req, res) => {
  const {
    receiverId,
    conversationId,
    callType,
    status,
    durationSec
  } = req.body;
  const id = uuidv4();
  await db.run(`
    INSERT INTO calls (id, caller_id, receiver_id, conversation_id, call_type, status, duration_sec)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `, id, req.user.id, receiverId || null, conversationId || null, callType || 'audio', status || 'completed', durationSec || 0);
  const created = await db.get('SELECT * FROM calls WHERE id = ?', id);
  res.json({
    call: created
  });
});

// Stories / Discover
app.get('/api/stories', authMiddleware, async (req, res) => {
  const rows = await db.all(`
    SELECT s.*, u.name as user_name, u.username, u.avatar as user_avatar
    FROM stories s
    JOIN users u ON u.id = s.user_id
    ORDER BY s.created_at DESC
    LIMIT 40
  `);
  res.json({
    stories: rows
  });
});
app.post('/api/stories', authMiddleware, async (req, res) => {
  const {
    content,
    bgGradient
  } = req.body;
  if (!content || !content.trim()) return res.status(400).json({
    error: 'Story content required'
  });
  const id = uuidv4();
  await db.run(`INSERT INTO stories (id, user_id, content, bg_gradient) VALUES (?, ?, ?, ?)`, id, req.user.id, content.trim(), bgGradient || 'purple-blue');
  const row = await db.get(`
    SELECT s.*, u.name as user_name, u.username, u.avatar as user_avatar
    FROM stories s JOIN users u ON u.id = s.user_id WHERE s.id = ?
  `, id);
  io.to('authenticated').emit('story:new', row);
  res.json({
    story: row
  });
});

// Smart Z-AI Helper
async function generateSmartReply(promptText, conversationId) {
  const text = (promptText || '').toLowerCase();
  if (text.includes('summarize') || text.includes('تلخيص') || text.includes('لخص')) {
    const recent = await db.all(`
      SELECT u.name, m.content FROM messages m
      JOIN users u ON u.id = m.sender_id
      WHERE m.conversation_id = ? AND m.type = 'text'
      ORDER BY m.created_at DESC LIMIT 6
    `, conversationId);
    if (recent.length <= 1) return 'No recent messages to summarize yet! Start chatting and I can summarize anytime. ⚡';
    const bullets = recent.reverse().map(r => `• ${r.name}: ${r.content}`).join('\n');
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
app.post('/api/ai/suggest', authMiddleware, async (req, res) => {
  const {
    conversationId
  } = req.body;
  if (!(await db.get('SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?', conversationId || '', req.user.id))) {
    return res.status(403).json({
      error: 'Not a member of this conversation'
    });
  }
  const last = await db.get(`
    SELECT content FROM messages WHERE conversation_id = ? AND sender_id != ? AND type = 'text'
    ORDER BY created_at DESC LIMIT 1
  `, conversationId, req.user.id);
  const txt = (last?.content || '').toLowerCase();
  const isArabic = /[\u0600-\u06FF]/.test(txt);
  const suggestions = isArabic ? ['تمام جداً 👍', 'هرد عليك كمان شوية ⚡', 'فكرة ممتازة! ❤️'] : ['Sounds great! 👍', 'On it, give me a minute ⚡', 'Let’s do it! 🚀'];
  res.json({
    suggestions
  });
});

// Socket.io Real-Time Engine
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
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
io.on('connection', socket => {
  let currentUserId = null;
  let authPending = false;
  const onEvent = (event, handler) => socket.on(event, async (...args) => {
    try {
      await handler(...args);
    } catch {
      socket.emit('request:error', {
        error: 'Invalid request'
      });
    }
  });
  onEvent('auth', async credentials => {
    if (currentUserId || authPending) return;
    authPending = true;
    try {
      const token = credentials?.token;
      const decoded = jwt.verify(token, JWT_SECRET);
      const user = await db.get('SELECT * FROM users WHERE id = ?', decoded.userId);
      if (!user || !socket.connected) return;
      currentUserId = user.id;
      socket.join('authenticated');
      if (!userSockets.has(currentUserId)) userSockets.set(currentUserId, new Set());
      userSockets.get(currentUserId).add(socket.id);
      socket.join(`user:${currentUserId}`);
      const convs = await db.all('SELECT conversation_id FROM conversation_members WHERE user_id = ?', currentUserId);
      for (const c of convs) socket.join(c.conversation_id);
      await db.run(`UPDATE users SET status = 'online', last_seen = datetime('now') WHERE id = ?`, currentUserId);
      io.to('authenticated').emit('user:status', {
        userId: currentUserId,
        status: 'online'
      });
      socket.emit('auth:ok', {
        userId: currentUserId
      });
    } catch {
      socket.emit('auth:error', {
        error: 'Invalid token'
      });
    } finally {
      authPending = false;
    }
  });
  const isMember = async conversationId => Boolean(currentUserId && conversationId && (await db.get('SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?', conversationId, currentUserId)));
  onEvent('conversation:join', async payload => {
    const conversationId = payload?.conversationId;
    if (await isMember(conversationId)) socket.join(conversationId);
  });
  onEvent('message:send', async (payload, ack) => {
    if (!currentUserId) return;
    const {
      conversationId,
      type = 'text',
      content,
      mediaUrl,
      durationSec = 0,
      replyToId = null
    } = payload;
    const member = await db.get('SELECT * FROM conversation_members WHERE conversation_id = ? AND user_id = ?', conversationId, currentUserId);
    if (!member) return;
    const msgId = uuidv4();
    await db.run(`
      INSERT INTO messages (id, conversation_id, sender_id, type, content, media_url, duration_sec, reply_to_id, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'delivered')
    `, msgId, conversationId, currentUserId, type, content || '', mediaUrl || null, durationSec, replyToId);
    await db.run(`
      UPDATE conversation_members
      SET unread_count = unread_count + 1
      WHERE conversation_id = ? AND user_id != ?
    `, conversationId, currentUserId);
    const row = await db.get(`
      SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
      FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?
    `, msgId);
    const formatted = await formatMessage(row);
    io.to(conversationId).emit('message:new', formatted);
    const otherMembers = await db.all('SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id != ?', conversationId, currentUserId);
    for (const om of otherMembers) {
      io.to(`user:${om.user_id}`).emit('conversation:updated', {
        conversationId
      });
    }
    if (typeof ack === 'function') ack({
      ok: true,
      message: formatted
    });

    // Auto-reply if Z-AI Assistant is in this direct chat
    if (conversationId === `ai-${currentUserId}` && type === 'text') {
      setTimeout(async () => {
        try {
          const aiText = await generateSmartReply(content, conversationId);
          const aiMsgId = uuidv4();
          await db.run(`
          INSERT INTO messages (id, conversation_id, sender_id, type, content, status)
          VALUES (?, ?, 'z-ai-assistant', 'text', ?, 'delivered')
        `, aiMsgId, conversationId, aiText);
          const aiRow = await db.get(`
          SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
          FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?
        `, aiMsgId);
          io.to(conversationId).emit('message:new', await formatMessage(aiRow));
        } catch (error) {
          console.error("Automatic reply failed", error);
        }
      }, 450);
    }
  });
  onEvent('message:read', async ({
    conversationId
  }) => {
    if (!(await isMember(conversationId))) return;
    await db.run(`UPDATE conversation_members SET unread_count = 0 WHERE conversation_id = ? AND user_id = ?`, conversationId, currentUserId);
    await db.run(`UPDATE messages SET status = 'read' WHERE conversation_id = ? AND sender_id != ? AND status != 'read'`, conversationId, currentUserId);
    io.to(conversationId).emit('message:status', {
      conversationId,
      status: 'read',
      readBy: currentUserId
    });
  });
  onEvent('message:react', async ({
    messageId,
    emoji
  }) => {
    if (!currentUserId || !messageId || !emoji) return;
    const msg = await db.get('SELECT * FROM messages WHERE id = ?', messageId);
    if (!msg || !(await isMember(msg.conversation_id))) return;
    let reactions = {};
    try {
      reactions = JSON.parse(msg.reactions_json || '{}');
    } catch {}
    const list = new Set(reactions[emoji] || []);
    if (list.has(currentUserId)) list.delete(currentUserId);else list.add(currentUserId);
    if (list.size === 0) delete reactions[emoji];else reactions[emoji] = Array.from(list);
    await db.run('UPDATE messages SET reactions_json = ? WHERE id = ?', JSON.stringify(reactions), messageId);
    const updated = await db.get(`
      SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
      FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?
    `, messageId);
    io.to(msg.conversation_id).emit('message:updated', await formatMessage(updated));
  });
  onEvent('message:edit', async ({
    messageId,
    content
  }) => {
    if (!currentUserId || !messageId) return;
    const msg = await db.get('SELECT * FROM messages WHERE id = ? AND sender_id = ?', messageId, currentUserId);
    if (!msg) return;
    await db.run('UPDATE messages SET content = ?, is_edited = 1 WHERE id = ?', content, messageId);
    const updated = await db.get(`
      SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
      FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?
    `, messageId);
    io.to(msg.conversation_id).emit('message:updated', await formatMessage(updated));
  });
  onEvent('message:delete', async ({
    messageId
  }) => {
    if (!currentUserId || !messageId) return;
    const msg = await db.get('SELECT * FROM messages WHERE id = ? AND sender_id = ?', messageId, currentUserId);
    if (!msg) return;
    await db.run('DELETE FROM messages WHERE id = ?', messageId);
    io.to(msg.conversation_id).emit('message:deleted', {
      messageId,
      conversationId: msg.conversation_id
    });
  });
  onEvent('message:pin', async ({
    messageId
  }) => {
    if (!currentUserId || !messageId) return;
    const msg = await db.get('SELECT * FROM messages WHERE id = ?', messageId);
    if (!msg || !(await isMember(msg.conversation_id))) return;
    const nextPin = msg.is_pinned ? 0 : 1;
    await db.run('UPDATE messages SET is_pinned = ? WHERE id = ?', nextPin, messageId);
    const updated = await db.get(`
      SELECT m.*, u.name as sender_name, u.avatar as sender_avatar
      FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?
    `, messageId);
    io.to(msg.conversation_id).emit('message:updated', await formatMessage(updated));
  });
  onEvent('typing:start', async ({
    conversationId
  }) => {
    if (!(await isMember(conversationId))) return;
    const user = await db.get('SELECT name FROM users WHERE id = ?', currentUserId);
    socket.to(conversationId).emit('typing:update', {
      conversationId,
      userId: currentUserId,
      name: user?.name,
      isTyping: true
    });
  });
  onEvent('typing:stop', async ({
    conversationId
  }) => {
    if (!(await isMember(conversationId))) return;
    socket.to(conversationId).emit('typing:update', {
      conversationId,
      userId: currentUserId,
      isTyping: false
    });
  });
  onEvent('disconnect', async () => {
    if (!currentUserId) return;
    const set = userSockets.get(currentUserId);
    if (set) {
      set.delete(socket.id);
      if (set.size === 0) {
        userSockets.delete(currentUserId);
        await db.run(`UPDATE users SET status = 'offline', last_seen = datetime('now') WHERE id = ?`, currentUserId);
        io.to('authenticated').emit('user:status', {
          userId: currentUserId,
          status: 'offline'
        });
      }
    }
  });
});
db.ready.then(() => server.listen(PORT, '0.0.0.0', () => {
  console.log(`Z Chat Server running on http://0.0.0.0:${PORT}`);
})).catch(error => { console.error('Database initialization failed', error); process.exit(1); });
