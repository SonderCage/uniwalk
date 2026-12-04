require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME
});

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

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`UniWalk running at http://localhost:${PORT}`));