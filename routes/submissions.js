const express = require('express');
const multer  = require('multer');
const crypto  = require('crypto');
const { run, get, all } = require('../database');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { uploadImage } = require('../services/storage');

function generateToken(id, timestamp) {
  const secret = process.env.JWT_SECRET || 'jpc_secret';
  return crypto.createHmac('sha256', secret)
    .update(`${id}:${timestamp}`)
    .digest('hex')
    .substring(0, 32);
}

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) return cb(new Error('Hanya file gambar yang diizinkan'));
    cb(null, true);
  },
});

const ROMAN = ['','I','II','III','IV','V','VI','VII','VIII','IX','X','XI','XII'];

// ── GET /api/submissions/next-no ─────────────────────────────────────────────
router.get('/next-no', requireAuth, async (req, res) => {
  try {
    const row  = await get('SELECT COUNT(*) as c FROM submissions');
    const count = parseInt(row?.c ?? row?.count ?? 0) + 1;
    const now  = new Date();
    const no   = `${String(count).padStart(3,'0')}/SS-JPC/${ROMAN[now.getMonth()+1]}/${now.getFullYear()}`;
    res.json({ ok: true, no });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST /api/submissions ─────────────────────────────────────────────────────

router.post('/', requireAuth, upload.array('evidence_images', 10), async (req, res) => {
  try {
    const formData     = JSON.parse(req.body.form_data || '{}');
    const signatureB64 = req.body.signature_b64 || null;
    const imageUrls    = [];

    // DEBUG: log file info to diagnose server upload issue
    console.log('[DEBUG CREATE] req.files count:', req.files?.length || 0);
    console.log('[DEBUG CREATE] content-type:', req.headers['content-type']);
    if (req.files?.length) {
      req.files.forEach((f, i) => console.log(`[DEBUG CREATE] file[${i}]:`, f.originalname, f.size, 'bytes'));
    }

    if (req.files?.length) {
      for (const file of req.files) {
        const url = await uploadImage(file.buffer, 'pest-control/evidence');
        imageUrls.push(url);
      }
    }

    const result = await run(
      `INSERT INTO submissions (form_data, signature_b64, image_urls, submitted_by) VALUES (?, ?, ?, ?)`,
      [JSON.stringify(formData), signatureB64, JSON.stringify(imageUrls), req.user.id]
    );

    res.status(201).json({ ok: true, id: result.lastID, image_urls: imageUrls });
  } catch (err) {
    console.error('[submissions POST]', err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/submissions — paginated list (karyawan only sees their own) ──────
router.get('/', requireAuth, async (req, res) => {
  try {
    const page    = Math.max(1, parseInt(req.query.page)  || 1);
    const limit   = Math.min(50, parseInt(req.query.limit) || 20);
    const offset  = (page - 1) * limit;
    const search  = req.query.search;
    const dateFrom = req.query.date_from;
    const dateTo   = req.query.date_to;

    const conditions = [];
    const params = [];

    // Supervisor: slip sendiri + seluruh slip karyawan. Karyawan: hanya milik sendiri.
    if (req.user.role === 'supervisor') {
      conditions.push(`(s.submitted_by = ? OR u.role = 'karyawan')`);
      params.push(req.user.id);
    } else if (req.user.role !== 'admin') {
      conditions.push(`s.submitted_by = ?`);
      params.push(req.user.id);
    }
    if (search)   { conditions.push(`s.form_data LIKE ?`); params.push(`%${search}%`); }
    if (dateFrom) { conditions.push(`JSON_UNQUOTE(JSON_EXTRACT(s.form_data, '$.tanggal')) >= ?`); params.push(dateFrom); }
    if (dateTo)   { conditions.push(`JSON_UNQUOTE(JSON_EXTRACT(s.form_data, '$.tanggal')) <= ?`); params.push(dateTo); }

    const where     = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const baseQuery = `FROM submissions s LEFT JOIN users u ON u.id = s.submitted_by ${where}`;

    const rows     = await all(`SELECT s.id, s.form_data, s.image_urls, s.submitted_by, s.created_at, s.updated_at, u.username, u.full_name ${baseQuery} ORDER BY s.created_at DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
    const totalRow = await get(`SELECT COUNT(*) as c ${baseQuery}`, params);

    const total  = parseInt(totalRow?.c ?? totalRow?.count ?? 0);
    const mapped = rows.map(r => {
      let formData = {};
      let imageUrls = [];
      try { formData = typeof r.form_data === 'string' ? JSON.parse(r.form_data) : (r.form_data || {}); } catch (_) {}
      try { imageUrls = typeof r.image_urls === 'string' ? JSON.parse(r.image_urls || '[]') : (r.image_urls || []); } catch (_) {}
      return { ...r, form_data: formData, image_urls: imageUrls };
    });
    res.json({ ok: true, data: mapped, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (err) {
    console.error('[submissions GET]', err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/submissions/:id ──────────────────────────────────────────────────
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const row = await get(`SELECT s.*, u.username, u.full_name, u.role AS author_role FROM submissions s LEFT JOIN users u ON u.id = s.submitted_by WHERE s.id = ?`, [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Tidak ditemukan' });
    if (req.user.role !== 'admin' && row.submitted_by !== req.user.id && !(req.user.role === 'supervisor' && row.author_role === 'karyawan')) return res.status(403).json({ error: 'Akses ditolak' });
    try { row.form_data = typeof row.form_data === 'string' ? JSON.parse(row.form_data) : (row.form_data || {}); } catch (_) { row.form_data = {}; }
    try { row.image_urls = typeof row.image_urls === 'string' ? JSON.parse(row.image_urls || '[]') : (row.image_urls || []); } catch (_) { row.image_urls = []; }
    delete row.signature_b64;
    res.json({ ok: true, data: row });
  } catch (err) {
    console.error('[submissions GET :id]', err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/submissions/:id/signature ───────────────────────────────────────
router.get('/:id/signature', requireAuth, async (req, res) => {
  try {
    const row = await get('SELECT s.signature_b64, s.submitted_by, u.role AS author_role FROM submissions s LEFT JOIN users u ON u.id = s.submitted_by WHERE s.id = ?', [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Tidak ditemukan' });
    if (req.user.role !== 'admin' && row.submitted_by !== req.user.id && !(req.user.role === 'supervisor' && row.author_role === 'karyawan')) return res.status(403).json({ error: 'Akses ditolak' });
    res.json({ ok: true, signature_b64: row.signature_b64 });
  } catch (err) {
    console.error('[submissions GET signature]', err);
    res.status(500).json({ error: err.message });
  }
});

// ── Shared edit handler ──────────────────────────────────────────────────────
async function handleEditSubmission(req, res) {
  try {
    const existing = await get('SELECT * FROM submissions WHERE id = ?', [req.params.id]);
    if (!existing) return res.status(404).json({ error: 'Tidak ditemukan' });
    if (req.user.role !== 'admin' && existing.submitted_by !== req.user.id) return res.status(403).json({ error: 'Akses ditolak' });

    const formData     = JSON.parse(req.body.form_data || existing.form_data);
    const signatureB64 = req.body.signature_b64 !== undefined ? (req.body.signature_b64 || null) : existing.signature_b64;

    // Determine base images to keep
    let imageUrls = [];
    if (req.body.kept_images) {
      imageUrls = JSON.parse(req.body.kept_images);
    } else {
      imageUrls = JSON.parse(existing.image_urls || '[]');
    }

    // Add new uploads
    if (req.files?.length) {
      for (const file of req.files) {
        const url = await uploadImage(file.buffer, 'pest-control/evidence');
        imageUrls.push(url);
      }
    }

    await run(
      `UPDATE submissions SET form_data = ?, signature_b64 = ?, image_urls = ?, updated_at = NOW() WHERE id = ?`,
      [JSON.stringify(formData), signatureB64, JSON.stringify(imageUrls), req.params.id]
    );

    res.json({ ok: true, image_urls: imageUrls });
  } catch (err) {
    console.error('[submissions EDIT]', err);
    res.status(500).json({ error: err.message });
  }
}

// Register on BOTH methods — PUT for backward compat, POST to bypass LiteSpeed file stripping
router.put('/:id', requireAuth, upload.array('evidence_images', 10), handleEditSubmission);
router.post('/edit/:id', requireAuth, upload.array('evidence_images', 10), handleEditSubmission);

// ── DELETE /api/submissions/:id ───────────────────────────────────────────────
router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  const result = await run('DELETE FROM submissions WHERE id = ?', [req.params.id]);
  if (result.changes === 0) return res.status(404).json({ error: 'Tidak ditemukan' });
  res.json({ ok: true, message: 'Submission dihapus' });
});

// ── GET /api/submissions/:id/share-link ──────────────────────────────────────
router.get('/:id/share-link', requireAuth, async (req, res) => {
  const row = await get('SELECT id FROM submissions WHERE id = ?', [req.params.id]);
  if (!row) return res.status(404).json({ error: 'Tidak ditemukan' });
  const t     = Date.now();
  const token = generateToken(req.params.id, t);
  const base  = `${req.protocol}://${req.get('host')}`;
  const url   = `${base}/api/reports/${req.params.id}/public?token=${token}&t=${t}`;
  res.json({ ok: true, url, expires_in: '7 hari' });
});

module.exports = router;
