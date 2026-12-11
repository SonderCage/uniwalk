require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const path = require('path');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const multer = require('multer');
const { v2: cloudinary } = require('cloudinary');
const rateLimit = require('express-rate-limit');
const compression = require('compression');

const app = express();
const isProd = process.env.NODE_ENV === 'production';
if (isProd) app.set('trust proxy', 1); // Render sits behind a proxy
app.use(express.json());
app.use(compression());
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: isProd, maxAge: 1000 * 60 * 60 * 4 }
}));

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  ssl: process.env.DB_SSL === 'true'
    ? { minVersion: 'TLSv1.2', rejectUnauthorized: true }
    : undefined,
  waitForConnections: true,
  connectionLimit: 5
});

function requireAdmin(req, res, next) {
  if (req.session.user && req.session.user.role === 'admin') return next();
  if (req.originalUrl.startsWith('/api')) {
    return res.status(401).json({ error: 'Not authorized' });
  }
  res.redirect('/login.html');
}

// Cloudinary images are delivered resized and in a lighter format; other paths are left alone
function optimizeImage(url, width) {
  if (url && url.includes('res.cloudinary.com') && url.includes('/upload/')) {
    return url.replace('/upload/', '/upload/f_auto,q_auto,w_' + width + ',c_limit/');
  }
  return url;
}

// Small square preview used inside the round navigation nodes
function thumbImage(url) {
  if (url && url.includes('res.cloudinary.com') && url.includes('/upload/')) {
    return url.replace('/upload/', '/upload/f_auto,q_auto,w_240,h_240,c_fill,g_center/');
  }
  return url;
}

// Returns all nodes and arrows in the format Pannellum expects
const DIRECTIONS = ['forward', 'up', 'down'];
app.get('/api/scenes', async (req, res) => {
  try {
    const width = req.query.size === 'small' ? 3072 : 4096;
    const [nodes] = await pool.query(
      'SELECT * FROM panorama_nodes WHERE is_active = TRUE ORDER BY node_id'
    );
    const [links] = await pool.query('SELECT * FROM directional_links');

    const scenes = {};
    const byId = new Map(nodes.map(n => [n.node_id, n]));
    nodes.forEach(n => {
      scenes[`node_${n.node_id}`] = {
        title: n.node_name,
        type: 'equirectangular',
        panorama: optimizeImage(n.image_path, width),
        hotSpots: []
      };
    });

      links.forEach(l => {
      const source = scenes[`node_${l.source_node_id}`];
      const target = scenes[`node_${l.target_node_id}`];
      if (source && target) {
        const dir = DIRECTIONS.includes(l.direction) ? l.direction : 'forward';
        source.hotSpots.push({
          direction: dir,
          thumbnail: thumbImage(byId.get(l.target_node_id).image_path),
          pitch: l.pitch,
          yaw: l.yaw,
          type: 'custom',
          cssClass: 'nav-arrow nav-' + dir,
          text: l.arrow_label || ('Go to ' + target.title),
          targetScene: `node_${l.target_node_id}`,
          direction: dir
        });
      }
    });

    const [infos] = await pool.query(
      `SELECT h.facility_id, h.node_id, h.yaw, h.pitch, f.facility_name
       FROM info_hotspots h
       JOIN facilities f ON f.facility_id = h.facility_id`
    );
    infos.forEach(i => {
      const scene = scenes[`node_${i.node_id}`];
      if (scene) {
        scene.hotSpots.push({
          pitch: i.pitch,
          yaw: i.yaw,
          type: 'custom',
          cssClass: 'info-marker',
          text: i.facility_name,
          facilityId: i.facility_id
        });
      }
    });

    res.json({
      firstScene: nodes.length ? `node_${nodes[0].node_id}` : null,
      scenes
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load scenes' });
  }
});

// ---------- Authentication ----------
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  message: { error: 'Too many login attempts. Try again in 15 minutes.' }
});

app.post('/api/login', loginLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }
    const [rows] = await pool.query('SELECT * FROM users WHERE email = ?', [email]);
    const user = rows[0];
    const ok = user && (await bcrypt.compare(password, user.password_hash));
    if (!ok) return res.status(401).json({ error: 'Invalid email or password' });

    req.session.regenerate(err => {
      if (err) return res.status(500).json({ error: 'Login failed' });
      req.session.user = { id: user.user_id, name: user.name, role: user.role };
      res.json({ ok: true, name: user.name });
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Login failed' });
  }
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', requireAdmin, (req, res) => {
  res.json(req.session.user);
});

// ---------- Protected admin area ----------
app.use('/admin', requireAdmin, express.static(path.join(__dirname, 'admin')));

app.get('/api/admin/nodes', requireAdmin, async (req, res) => {
  try {
    const [nodes] = await pool.query('SELECT * FROM panorama_nodes ORDER BY node_id');
    res.json(nodes);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load nodes' });
  }
});

// ---------- Image upload settings (stored on Cloudinary) ----------
const ALLOWED = ['image/jpeg', 'image/png', 'image/webp'];

const upload = multer({
  storage: multer.memoryStorage(),            // keep the file in memory, then send it to the cloud
  limits: { fileSize: 10 * 1024 * 1024 },     // 10 MB
  fileFilter: (req, file, cb) => cb(null, ALLOWED.includes(file.mimetype))
});

function handleUpload(req, res, next) {
  upload.single('image')(req, res, err => {
    if (err) {
      return res.status(400).json({
        error: err.code === 'LIMIT_FILE_SIZE' ? 'Image is too large (max 10 MB)' : 'Upload failed'
      });
    }
    next();
  });
}

function uploadToCloud(buffer) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder: 'uniwalk', resource_type: 'image' },
      (err, result) => (err ? reject(err) : resolve(result))
    );
    stream.end(buffer);
  });
}

// Deletes an image from Cloudinary when its location is deleted
function removeUpload(imagePath) {
  if (!imagePath) return;
  const m = imagePath.match(/res\.cloudinary\.com\/.+?\/upload\/(?:v\d+\/)?(.+)\.[a-z0-9]+$/i);
  if (m) {
    cloudinary.uploader.destroy(m[1])
      .catch(err => console.error('Cloudinary delete failed:', err.message));
  }
}

// ---------- Locations (nodes) ----------
app.post('/api/admin/nodes', requireAdmin, handleUpload, async (req, res) => {
  try {
    const name = (req.body.node_name || '').trim();
    const area = (req.body.building_area || '').trim();
    if (!name || !req.file) {
      return res.status(400).json({ error: 'A name and a JPG, PNG or WebP image are required' });
    }
    const uploaded = await uploadToCloud(req.file.buffer);
    try {
      const [result] = await pool.query(
        'INSERT INTO panorama_nodes (node_name, building_area, image_path) VALUES (?, ?, ?)',
        [name, area || null, uploaded.secure_url]
      );
      res.status(201).json({ node_id: result.insertId });
    } catch (dbErr) {
      await cloudinary.uploader.destroy(uploaded.public_id); // don't leave an orphan image
      throw dbErr;
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to add location' });
  }
});

app.put('/api/admin/nodes/:id', requireAdmin, async (req, res) => {
  try {
    const name = (req.body.node_name || '').trim();
    if (!name) return res.status(400).json({ error: 'Name is required' });
    await pool.query(
      'UPDATE panorama_nodes SET node_name = ?, building_area = ?, is_active = ? WHERE node_id = ?',
      [name, (req.body.building_area || '').trim() || null, req.body.is_active ? 1 : 0, req.params.id]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update location' });
  }
});

app.delete('/api/admin/nodes/:id', requireAdmin, async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT image_path FROM panorama_nodes WHERE node_id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    await pool.query('DELETE FROM panorama_nodes WHERE node_id = ?', [req.params.id]); // arrows are removed too
    removeUpload(rows[0].image_path);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete location' });
  }
});

// ---------- Arrows (directional links) ----------
app.get('/api/admin/links', requireAdmin, async (req, res) => {
  try {
    const [links] = await pool.query(
      `SELECT l.*, s.node_name AS source_name, t.node_name AS target_name
       FROM directional_links l
       JOIN panorama_nodes s ON s.node_id = l.source_node_id
       JOIN panorama_nodes t ON t.node_id = l.target_node_id
       ORDER BY l.source_node_id, l.link_id`
    );
    res.json(links);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load arrows' });
  }
});

app.post('/api/admin/links', requireAdmin, async (req, res) => {
  try {
    const source = Number(req.body.source_node_id);
    const target = Number(req.body.target_node_id);
    const yaw = Number(req.body.yaw);
    const pitch = Number(req.body.pitch);
    const label = (req.body.arrow_label || '').trim();
    const direction = req.body.direction === undefined ? 'forward' : req.body.direction;

    if (!Number.isInteger(source) || !Number.isInteger(target) || source === target) {
      return res.status(400).json({ error: 'Choose two different locations' });
    }
    if (!Number.isFinite(yaw) || yaw < -180 || yaw > 180) {
      return res.status(400).json({ error: 'Yaw must be between -180 and 180' });
    }
    if (!Number.isFinite(pitch) || pitch < -90 || pitch > 90) {
      return res.status(400).json({ error: 'Pitch must be between -90 and 90' });
    }
    if (!DIRECTIONS.includes(direction)) {
      return res.status(400).json({ error: 'Direction must be forward, up or down' });
    }
    await pool.query(
      `INSERT INTO directional_links (source_node_id, target_node_id, yaw, pitch, arrow_label, direction)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [source, target, yaw, pitch, label || null, direction]
    );
    res.status(201).json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to add arrow' });
  }
});

app.put('/api/admin/links/:id', requireAdmin, async (req, res) => {
  try {
    const direction = req.body.direction;
    if (!DIRECTIONS.includes(direction)) {
      return res.status(400).json({ error: 'Direction must be forward, up or down' });
    }
    const [result] = await pool.query(
      'UPDATE directional_links SET direction = ? WHERE link_id = ?',
      [direction, req.params.id]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Arrow not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update arrow' });
  }
});

app.delete('/api/admin/links/:id', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM directional_links WHERE link_id = ?', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete arrow' });
  }
});

// ---------- Public facility directory ----------
app.get('/api/facilities', async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT f.facility_id, f.node_id, f.facility_name, f.category,
              f.description, f.operating_hours, f.contact_details
       FROM facilities f
       JOIN panorama_nodes n ON n.node_id = f.node_id
       WHERE n.is_active = TRUE
       ORDER BY f.facility_name`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load facilities' });
  }
});

// ---------- Facilities (admin) ----------
function parseFacility(b) {
  const f = {
    node_id: Number(b.node_id),
    facility_name: (b.facility_name || '').trim(),
    category: (b.category || '').trim(),
    description: (b.description || '').trim() || null,
    operating_hours: (b.operating_hours || '').trim() || null,
    contact_details: (b.contact_details || '').trim() || null,
    yaw: Number(b.yaw),
    pitch: Number(b.pitch)
  };
  if (!Number.isInteger(f.node_id)) return { error: 'Choose a location' };
  if (!f.facility_name || !f.category) return { error: 'Name and category are required' };
  if (f.facility_name.length > 120 || f.category.length > 50 ||
      (f.operating_hours || '').length > 80 || (f.contact_details || '').length > 150) {
    return { error: 'One of the fields is too long' };
  }
  if (!Number.isFinite(f.yaw) || f.yaw < -180 || f.yaw > 180) return { error: 'Yaw must be between -180 and 180' };
  if (!Number.isFinite(f.pitch) || f.pitch < -90 || f.pitch > 90) return { error: 'Pitch must be between -90 and 90' };
  return { f };
}

app.get('/api/admin/facilities', requireAdmin, async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT f.*, n.node_name, h.yaw, h.pitch
       FROM facilities f
       JOIN panorama_nodes n ON n.node_id = f.node_id
       LEFT JOIN info_hotspots h ON h.facility_id = f.facility_id
       ORDER BY f.facility_name`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load facilities' });
  }
});

app.post('/api/admin/facilities', requireAdmin, async (req, res) => {
  const { f, error } = parseFacility(req.body);
  if (error) return res.status(400).json({ error });

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [result] = await conn.query(
      `INSERT INTO facilities (node_id, facility_name, category, description, operating_hours, contact_details)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [f.node_id, f.facility_name, f.category, f.description, f.operating_hours, f.contact_details]
    );
    await conn.query(
      'INSERT INTO info_hotspots (node_id, facility_id, yaw, pitch) VALUES (?, ?, ?, ?)',
      [f.node_id, result.insertId, f.yaw, f.pitch]
    );
    await conn.commit();
    res.status(201).json({ facility_id: result.insertId });
  } catch (err) {
    await conn.rollback();
    console.error(err);
    if (err.code === 'ER_NO_REFERENCED_ROW_2') return res.status(400).json({ error: 'That location does not exist' });
    res.status(500).json({ error: 'Failed to add facility' });
  } finally {
    conn.release();
  }
});

app.put('/api/admin/facilities/:id', requireAdmin, async (req, res) => {
  const { f, error } = parseFacility(req.body);
  if (error) return res.status(400).json({ error });

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [upd] = await conn.query(
      `UPDATE facilities SET node_id = ?, facility_name = ?, category = ?, description = ?,
              operating_hours = ?, contact_details = ?
       WHERE facility_id = ?`,
      [f.node_id, f.facility_name, f.category, f.description, f.operating_hours, f.contact_details, req.params.id]
    );
    if (!upd.affectedRows) {
      await conn.rollback();
      return res.status(404).json({ error: 'Facility not found' });
    }
    const [existing] = await conn.query('SELECT hotspot_id FROM info_hotspots WHERE facility_id = ?', [req.params.id]);
    if (existing.length) {
      await conn.query(
        'UPDATE info_hotspots SET node_id = ?, yaw = ?, pitch = ? WHERE facility_id = ?',
        [f.node_id, f.yaw, f.pitch, req.params.id]
      );
    } else {
      await conn.query(
        'INSERT INTO info_hotspots (node_id, facility_id, yaw, pitch) VALUES (?, ?, ?, ?)',
        [f.node_id, req.params.id, f.yaw, f.pitch]
      );
    }
    await conn.commit();
    res.json({ ok: true });
  } catch (err) {
    await conn.rollback();
    console.error(err);
    if (err.code === 'ER_NO_REFERENCED_ROW_2') return res.status(400).json({ error: 'That location does not exist' });
    res.status(500).json({ error: 'Failed to update facility' });
  } finally {
    conn.release();
  }
});

app.delete('/api/admin/facilities/:id', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM facilities WHERE facility_id = ?', [req.params.id]); // marker is removed too
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete facility' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`UniWalk running at http://localhost:${PORT}`));