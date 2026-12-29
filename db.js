const { createClient } = require('@libsql/client');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const remoteUrl = process.env.TURSO_DATABASE_URL;
if (process.env.NODE_ENV === 'production' && (!remoteUrl || !process.env.TURSO_AUTH_TOKEN)) {
  throw new Error('Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN for persistent storage.');
}
if (remoteUrl && !remoteUrl.startsWith('libsql://') && !remoteUrl.startsWith('https://') && process.env.NODE_ENV === 'production') {
  throw new Error('Production requires a remote Turso URL.');
}
const dataDir = process.env.DATA_DIR || __dirname;
if (!remoteUrl) fs.mkdirSync(dataDir, { recursive: true });
const client = createClient({
  url: remoteUrl || pathToFileURL(path.join(dataDir, 'zchat.db')).href,
  authToken: process.env.TURSO_AUTH_TOKEN
});
const db = {
  async all(sql, ...args) { return (await client.execute({ sql, args })).rows.map(row => ({ ...row })); },
  async get(sql, ...args) { return (await this.all(sql, ...args))[0]; },
  async run(sql, ...args) { return client.execute({ sql, args }); }
};
db.ready = (async () => {
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await client.executeMultiple(schema);
  await require('./seed')(db);
})();
module.exports = db;
