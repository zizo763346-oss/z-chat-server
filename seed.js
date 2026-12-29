const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
module.exports = function(db) {
async function seedDefaults() {
  const aiExists = await db.get('SELECT id FROM users WHERE id = ?', 'z-ai-assistant');
  if (!aiExists) {
    const defaultSettings = JSON.stringify({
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
    });
    await db.run(`
      INSERT INTO users (id, name, username, email, password_hash, avatar, bio, status, last_seen, settings_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?)
    `, 'z-ai-assistant', 'Z-AI Assistant ⚡', 'z_ai', 'ai@zchat.app', bcrypt.hashSync('zchat-ai-internal', 8), 'https://api.dicebear.com/9.x/bottts-neutral/png?seed=ZChatAI&backgroundColor=7c3aed', 'Your smart Z Chat AI companion — ask me anything or summarize chats!', 'online', defaultSettings);
  }

  // Seed a public community channel if none exists
  const globalGroup = await db.get('SELECT id FROM conversations WHERE id = ?', 'zchat-community');
  if (!globalGroup) {
    await db.run(`
      INSERT INTO conversations (id, type, name, avatar, created_by)
      VALUES (?, 'group', 'Z Chat Community ⚡', ?, 'z-ai-assistant')
    `, 'zchat-community', 'https://api.dicebear.com/9.x/shapes/png?seed=ZCommunity&backgroundColor=4f46e5');
    await db.run(`
      INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, role, unread_count)
      VALUES ('zchat-community', 'z-ai-assistant', 'admin', 0)
    `);
    await db.run(`
      INSERT INTO messages (id, conversation_id, sender_id, type, content, status)
      VALUES (?, 'zchat-community', 'z-ai-assistant', 'text', 'Welcome to Z Chat Community! Say hello and connect with others using @username. ⚡', 'read')
    `, uuidv4());
  }
}

return seedDefaults();
};
