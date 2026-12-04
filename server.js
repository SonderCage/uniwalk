require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const path = require('path');
const bcrypt = require('bcryptjs');
const session = require('express-session');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 4 } // 4 hours
}));

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME
});

function requireAdmin(req, res, next) {
  if (req.session.user && req.session.user.role === 'admin') return next();
  if (req.originalUrl.startsWith('/api')) {
    return res.status(401).json({ error: 'Not authorized' });
  }
  res.redirect('/login.html');
}

// Returns all nodes and arrows in the format Pannellum expects
app.get('/api/scenes', async (req, res) => {
  try {
    const [nodes] = await pool.query(
      'SELECT * FROM panorama_nodes WHERE is_active = TRUE ORDER BY node_id'
    );
    const [links] = await pool.query('SELECT * FROM directional_links');

    const scenes = {};
    nodes.forEach(n => {
      scenes[`node_${n.node_id}`] = {
        title: n.node_name,
        type: 'equirectangular',
        panorama: n.image_path,
        hotSpots: []
      };
    });

    links.forEach(l => {
      const source = scenes[`node_${l.source_node_id}`];
      const targetExists = scenes[`node_${l.target_node_id}`];
      if (source && targetExists) {
        source.hotSpots.push({
          pitch: l.pitch,
          yaw: l.yaw,
          type: 'scene',
          text: l.arrow_label,
          sceneId: `node_${l.target_node_id}`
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
app.post('/api/login', async (req, res) => {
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

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`UniWalk running at http://localhost:${PORT}`));