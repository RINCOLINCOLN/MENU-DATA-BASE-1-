#!/usr/bin/env node
/**
 * Sync demo pair — two screens, two DIFFERENT videos, identical duration.
 *
 * This is the case the owner described: "each tv will have there own animation
 * video", and they must play frame-aligned. Both files are exactly 20.000 s, so
 * the shared timeline keeps them in step through every loop.
 *
 * Idempotent: safe to re-run (upserts by slug / template name, owner screens
 * and other demo boards are untouched).
 *
 *   node server/db/make-sync-demo.cjs
 *
 * Videos (regenerate with server/scripts/make-sync-demo-videos.sh if missing):
 *   /uploads/demo/sync-left-20s.mp4
 *   /uploads/demo/sync-right-20s.mp4
 */
const path = require('path');
const Database = require('better-sqlite3');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'menuvo.db');
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

// Same idempotent migration the server runs at boot (database.js), so this
// script works on a database that has never been opened by the new server.
if (!db.prepare('PRAGMA table_info(screens)').all().some((c) => c.name === 'sync_group')) {
  db.exec('ALTER TABLE screens ADD COLUMN sync_group TEXT');
}
db.exec(`CREATE TABLE IF NOT EXISTS sync_groups (
  name TEXT PRIMARY KEY,
  anchor_ms INTEGER NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
)`);

const RESTAURANT_ID = process.env.SYNC_DEMO_RESTAURANT_ID || '395ee58f-2d9a-4bca-8ee8-5a0c209afac9';
const GROUP = 'sync-demo-pair';

const layout = {
  version: 1,
  coords: 'percent',
  width: 1920,
  height: 1080,
  background: { type: 'video' },
  elements: [
    {
      id: 'brand', type: 'text', x: 6, y: 5, width: 88, height: 11, z_index: 2,
      align: 'center', font_family: 'Georgia, serif', font_size: 58,
      font_size_min: 30, font_size_max: 68, color: '#ffffff',
      letter_spacing: '0.10em', text_transform: 'uppercase', text: 'Lumenu Sync Demo',
    },
    {
      id: 'menu', type: 'menu_items', x: 8, y: 22, width: 84, height: 62,
      z_index: 1, align: 'left', font_size: 34, font_size_min: 16, font_size_max: 42,
      color: '#ffffff', background_color: 'rgba(0,0,0,0.42)',
      padding: '18px 24px', border_radius: '12px',
    },
    {
      id: 'footer', type: 'text', x: 6, y: 88, width: 88, height: 7, z_index: 2,
      align: 'center', font_size: 24, font_size_min: 14, font_size_max: 30,
      color: '#fefcbf', text: 'Two TVs · one timeline',
    },
  ],
};

const screens = [
  {
    slug: 'sync-left-tv', name: 'Sync Demo — Left TV',
    template: { id: 'tmpl-sync-demo-left', name: 'Sync Demo — Left (20s)' },
    video: '/uploads/demo/sync-left-20s.mp4',
    items: [
      ['Espresso', 3.5, 'Coffee'], ['Flat White', 4.75, 'Coffee'],
      ['Avocado Toast', 11.5, 'Brunch'], ['Shakshuka', 14.0, 'Brunch'],
      ['Almond Croissant', 5.25, 'Bakery'],
    ],
  },
  {
    slug: 'sync-right-tv', name: 'Sync Demo — Right TV',
    template: { id: 'tmpl-sync-demo-right', name: 'Sync Demo — Right (20s)' },
    video: '/uploads/demo/sync-right-20s.mp4',
    items: [
      ['Cappuccino', 4.25, 'Coffee'], ['Cold Brew', 5.0, 'Coffee'],
      ['Eggs Benedict', 15.5, 'Brunch'], ['Smoked Salmon Bagel', 13.25, 'Brunch'],
      ['Cinnamon Roll', 4.95, 'Bakery'],
    ],
  },
];

const restaurant = db.prepare('SELECT id FROM restaurants WHERE id = ?').get(RESTAURANT_ID);
if (!restaurant) {
  console.error(`Restaurant ${RESTAURANT_ID} not found — set SYNC_DEMO_RESTAURANT_ID.`);
  process.exit(1);
}

const run = db.transaction(() => {
  // Anchor must exist before either TV asks for the timeline.
  db.prepare('INSERT OR IGNORE INTO sync_groups (name, anchor_ms) VALUES (?, ?)')
    .run(GROUP, Date.now());

  screens.forEach((s, index) => {
    const existing = db.prepare('SELECT id FROM screens WHERE unique_slug = ?').get(s.slug);
    const screenId = existing ? existing.id : `screen-${s.slug}`;

    db.prepare(`
      INSERT INTO templates (id, name, video_url, video_duration_ms, orientation, config_json)
      VALUES (?, ?, ?, ?, 'landscape', ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, video_url = excluded.video_url,
        video_duration_ms = excluded.video_duration_ms,
        orientation = excluded.orientation, config_json = excluded.config_json
    `).run(s.template.id, s.template.name, s.video, 20000, JSON.stringify(layout));

    if (existing) {
      db.prepare(`
        UPDATE screens SET name = ?, orientation = 'landscape', template_id = ?,
          sync_group = ?, sort_order = ?
        WHERE id = ?
      `).run(s.name, s.template.id, GROUP, 90 + index, screenId);
    } else {
      db.prepare(`
        INSERT INTO screens (id, restaurant_id, name, unique_slug, orientation, template_id, sort_order, sync_group)
        VALUES (?, ?, ?, ?, 'landscape', ?, ?, ?)
      `).run(screenId, RESTAURANT_ID, s.name, s.slug, s.template.id, 90 + index, GROUP);
    }

    const count = db.prepare('SELECT COUNT(*) AS n FROM menu_items WHERE screen_id = ?').get(screenId).n;
    if (count === 0) {
      const insert = db.prepare(`
        INSERT INTO menu_items (id, screen_id, name, price, category, availability, sort_order)
        VALUES (?, ?, ?, ?, ?, 'available', ?)
      `);
      s.items.forEach(([name, price, category], i) => {
        insert.run(`mi-${s.slug}-${i}`, screenId, name, price, category, i);
      });
    }
    console.log(`${existing ? 'updated' : 'created'} screen ${s.slug} (${screenId}) → ${s.video}`);
  });
});
run();
console.log(`sync group "${GROUP}" ready — both screens carry different 20.000s videos.`);
db.close();
