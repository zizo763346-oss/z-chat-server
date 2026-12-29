const multer = require('multer');
const { v4: uuidv4 } = require('uuid');

const extensions = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp',
  'image/gif': '.gif', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a',
  'audio/aac': '.aac', 'audio/ogg': '.ogg', 'audio/webm': '.weba',
  'audio/wav': '.wav', 'audio/x-wav': '.wav', 'video/mp4': '.mp4',
  'video/webm': '.webm', 'application/pdf': '.pdf'
};
const chunkSize = 192 * 1024;

module.exports = function installMediaRoutes(app, authMiddleware, db) {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1 } });
  app.post('/api/upload', authMiddleware, upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const ext = extensions[req.file.mimetype];
    if (!ext) return res.status(400).json({ error: 'Unsupported file type' });
    const id = uuidv4() + ext;
    try {
      for (let offset = 0, sequence = 0; offset < req.file.buffer.length; offset += chunkSize, sequence++) {
        const data = req.file.buffer.subarray(offset, offset + chunkSize).toString('base64');
        await db.run('INSERT INTO media_chunks (upload_id, sequence, data) VALUES (?, ?, ?)', id, sequence, data);
      }
      await db.run('INSERT INTO media_uploads (id, filename, mimetype, size) VALUES (?, ?, ?, ?)',
        id, req.file.originalname, req.file.mimetype, req.file.size);
      const base = process.env.RENDER_EXTERNAL_URL || req.protocol + '://' + req.get('host');
      res.json({ url: base + '/uploads/' + id, filename: req.file.originalname,
        mimetype: req.file.mimetype, size: req.file.size });
    } catch (error) {
      try { await db.run('DELETE FROM media_chunks WHERE upload_id = ?', id); } catch {}
      throw error;
    }
  });
  app.get('/uploads/:id', async (req, res) => {
    const id = req.params.id;
    if (!/^[a-f0-9-]{36}[.][a-z0-9]+$/i.test(id)) return res.sendStatus(404);
    const file = await db.get('SELECT * FROM media_uploads WHERE id = ?', id);
    if (!file) return res.sendStatus(404);
    const rows = await db.all('SELECT data FROM media_chunks WHERE upload_id = ? ORDER BY sequence', id);
    const bytes = Buffer.concat(rows.map(row => Buffer.from(row.data, 'base64')));
    res.setHeader('Content-Type', file.mimetype);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Accept-Ranges', 'bytes');
    const range = req.range(bytes.length);
    if (range === -1) {
      res.setHeader('Content-Range', 'bytes */' + bytes.length);
      return res.sendStatus(416);
    }
    if (Array.isArray(range) && range.type === 'bytes' && range.length === 1) {
      const { start, end } = range[0];
      res.status(206);
      res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + bytes.length);
      return res.send(bytes.subarray(start, end + 1));
    }
    res.send(bytes);
  });
};
