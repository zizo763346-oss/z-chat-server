const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'zchat-test-'));
const root = path.resolve(__dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let server;
const sockets = [];
async function main() {
  const port = await new Promise(resolve => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  const base = 'http://127.0.0.1:' + port;
  const env = { ...process.env, PORT: String(port), DATA_DIR: data,
    NODE_ENV: 'test', JWT_SECRET: crypto.randomBytes(32).toString('hex') };
  async function start() {
    server = spawn(process.execPath, ['index.js'], { cwd: root, env, stdio: 'ignore' });
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(base + '/api/health')).ok) return; } catch {}
      if (server.exitCode !== null) throw Error('Server exited');
      await delay(100);
    }
    throw Error('Startup timeout');
  }
  async function stop() {
    if (!server || server.exitCode !== null) return;
    await new Promise(resolve => { server.once('exit', resolve); server.kill(); });
  }
  async function api(route, body, token) {
    const res = await fetch(base + route, { method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return [res.status, await res.json()];
  }
  async function socket(token) {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/socket.io/?EIO=4&transport=websocket');
    sockets.push(ws);
    const events = [];
    ws.addEventListener('message', e => {
      const s = String(e.data);
      if (s.startsWith('0')) ws.send('40');
      else if (s === '2') ws.send('3');
      else if (s.startsWith('40')) ws.send('42' + JSON.stringify(['auth', { token }]));
      else if (s.startsWith('42')) events.push(JSON.parse(s.slice(2)));
    });
    async function wait(event) {
      for (let i = 0; i < 100; i++) {
        const found = events.find(e => e[0] === event);
        if (found) return found[1];
        await delay(50);
      }
      throw Error('Missing event ' + event);
    }
    await wait('auth:ok');
    return { ws, events, wait, send: (event, payload) => ws.send('42' + JSON.stringify([event, payload])) };
  }
  await start();
  const users = [];
  for (const name of ['alice', 'bob', 'charlie']) {
    const [status, user] = await api('/api/auth/register', { name, username: name, password: 'test-password-123' });
    assert.equal(status, 200);
    users.push(user);
  }
  assert.equal((await api('/api/auth/login', { identifier: 'alice', password: 'test-password-123' }))[0], 200);
  assert.equal((await api('/api/auth/social', { email: 'alice@zchat.local' }))[0], 503);
  assert.equal((await api('/api/ai/suggest', { conversationId: 'unknown' }, users[0].token))[0], 403);
  const form = new FormData();
  const sample = Buffer.from('test image bytes');
  form.append('file', new Blob([sample], { type: 'image/png' }), 'image.png');
  const uploadResponse = await fetch(base + '/api/upload', {
    method: 'POST', headers: { Authorization: 'Bearer ' + users[0].token }, body: form
  });
  assert.equal(uploadResponse.status, 200);
  const uploaded = await uploadResponse.json();
  assert.deepEqual(Buffer.from(await (await fetch(uploaded.url)).arrayBuffer()), sample);
  const partial = await fetch(uploaded.url, { headers: { Range: 'bytes=0-3' } });
  assert.equal(partial.status, 206);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), sample.subarray(0, 4));
  const [status, result] = await api('/api/conversations/direct', { targetUserId: users[1].user.id }, users[0].token);
  assert.equal(status, 200);
  const conversationId = result.conversation.id;
  const alice = await socket(users[0].token);
  const bob = await socket(users[1].token);
  const charlie = await socket(users[2].token);
  charlie.send('conversation:join', { conversationId });
  alice.send('message:send', { conversationId, content: 'Private message' });
  await bob.wait('message:new');
  await delay(300);
  assert(!charlie.events.some(e => e[0] === 'message:new'));
  for (const ws of sockets) ws.close();
  await stop();
  await start();
  assert.equal((await api('/api/auth/login', { identifier: 'alice', password: 'test-password-123' }))[0], 200);
  assert.deepEqual(Buffer.from(await (await fetch(uploaded.url)).arrayBuffer()), sample);
  await stop();
  console.log('PASS: Node 22 startup, registration, login, private Socket.IO messages, social sign-in disabled, persistence');
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => {
  for (const ws of sockets) { try { ws.close(); } catch {} }
  if (server && server.exitCode === null) server.kill();
  fs.rmSync(data, { recursive: true, force: true });
});
