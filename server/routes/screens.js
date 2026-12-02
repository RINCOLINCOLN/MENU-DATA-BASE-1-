import { Router } from 'express';
import { getDb } from '../db/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { buildSyncPayload, getOrCreateAnchorMs, normalizeGroupName } from '../lib/sync.js';

const router = Router();
router.use(authMiddleware);

/**
 * Helper: detect if a param is a UUID (has hyphens and is 36 chars) or a friendly slug.
 * Query by unique_slug if not a UUID, otherwise by id.
 */
function lookupScreen(db, param, userId) {
  const isUuid = param.includes('-') && param.length === 36;
  const column = isUuid ? 's.id' : 's.unique_slug';
  return db.prepare(`
    SELECT s.*, r.name as restaurant_name, t.name as template_name, t.video_url,
           t.video_duration_ms, t.config_json
    FROM screens s
    JOIN restaurants r ON s.restaurant_id = r.id
    LEFT JOIN templates t ON s.template_id = t.id
    WHERE ${column} = ? AND r.user_id = ?
  `).get(param, userId);
}

function lookupScreenForWrite(db, param, userId) {
  const isUuid = param.includes('-') && param.length === 36;
  const column = isUuid ? 's.id' : 's.unique_slug';
  return db.prepare(`
    SELECT s.* FROM screens s
    JOIN restaurants r ON s.restaurant_id = r.id
    WHERE ${column} = ? AND r.user_id = ?
  `).get(param, userId);
}

// GET /api/screens/:id — get single screen (by UUID or slug)
router.get('/:id', (req, res) => {
  const db = getDb();
  const screen = lookupScreen(db, req.params.id, req.user.id);
  if (!screen) {
    return res.status(404).json({ error: 'Screen not found' });
  }
  res.json({ screen });
});

// PATCH /api/screens/:id — update screen (by UUID or slug)
router.patch('/:id', (req, res) => {
  const db = getDb();
  const screen = lookupScreenForWrite(db, req.params.id, req.user.id);
  if (!screen) {
    return res.status(404).json({ error: 'Screen not found' });
  }

  const { name, orientation, template_id, slug, sort_order, sync_group } = req.body;
  const updates = [];
  const values = [];

  if (name !== undefined) { updates.push('name = ?'); values.push(name); }
  if (orientation !== undefined) { updates.push('orientation = ?'); values.push(orientation); }
  if (template_id !== undefined) { updates.push('template_id = ?'); values.push(template_id); }
  if (slug !== undefined) { updates.push('unique_slug = ?'); values.push(slug); }
  if (sync_group !== undefined) {
    const group = normalizeGroupName(sync_group);
    updates.push('sync_group = ?');
    values.push(group);
    if (group) getOrCreateAnchorMs(db, group); // anchor exists before any TV asks
  }
  if (sort_order !== undefined) {
    const n = Number(sort_order);
    if (Number.isNaN(n)) return res.status(400).json({ error: 'sort_order must be a number' });
    updates.push('sort_order = ?'); values.push(Math.round(n));
  }

  if (updates.length === 0) {
    return res.status(400).json({ error: 'No fields to update' });
  }

  values.push(screen.id);
  db.prepare(`UPDATE screens SET ${updates.join(', ')} WHERE id = ?`).run(...values);

  const updated = db.prepare('SELECT * FROM screens WHERE id = ?').get(screen.id);
  res.json({ screen: updated });
});

// GET /api/screens/:id/sync — sync-group state for the dashboard screen page
// (group name, members with their REAL video durations, mismatch warning).
router.get('/:id/sync', (req, res) => {
  const db = getDb();
  const screen = lookupScreen(db, req.params.id, req.user.id);
  if (!screen) return res.status(404).json({ error: 'Screen not found' });
  res.json({ sync: buildSyncPayload(db, screen, screen) });
});

// POST /api/screens/:id/sync { partner_screen_id } — "play in sync with…"
// Puts BOTH screens in one group and returns the resulting sync state.
router.post('/:id/sync', (req, res) => {
  const db = getDb();
  const screen = lookupScreen(db, req.params.id, req.user.id);
  if (!screen) return res.status(404).json({ error: 'Screen not found' });

  const partner = lookupScreen(db, String(req.body?.partner_screen_id || ''), req.user.id);
  if (!partner) return res.status(404).json({ error: 'Partner screen not found' });
  if (partner.id === screen.id) {
    return res.status(400).json({ error: 'A screen cannot sync with itself' });
  }

  // Reuse an existing group if either screen already belongs to one, so
  // grouping a third TV joins the pair instead of forking a new timeline.
  const group = screen.sync_group || partner.sync_group
    || normalizeGroupName(`sync-${screen.unique_slug}-${partner.unique_slug}`);

  const apply = db.transaction(() => {
    const stmt = db.prepare('UPDATE screens SET sync_group = ? WHERE id = ?');
    stmt.run(group, screen.id);
    stmt.run(group, partner.id);
    getOrCreateAnchorMs(db, group);
  });
  apply();

  const updated = lookupScreen(db, screen.id, req.user.id);
  res.json({ sync: buildSyncPayload(db, updated, updated) });
});

// DELETE /api/screens/:id/sync — leave the sync group (screen plays alone again)
router.delete('/:id/sync', (req, res) => {
  const db = getDb();
  const screen = lookupScreenForWrite(db, req.params.id, req.user.id);
  if (!screen) return res.status(404).json({ error: 'Screen not found' });
  db.prepare('UPDATE screens SET sync_group = NULL WHERE id = ?').run(screen.id);
  res.json({ sync: null });
});

// POST /api/screens/reorder — persist ordering of screens within one restaurant
router.post('/reorder', (req, res) => {
  const db = getDb();
  const { screen_ids } = req.body;

  if (!Array.isArray(screen_ids) || screen_ids.length === 0) {
    return res.status(400).json({ error: 'screen_ids array is required' });
  }
  if (new Set(screen_ids).size !== screen_ids.length) {
    return res.status(400).json({ error: 'screen_ids must not contain duplicates' });
  }

  const placeholders = screen_ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT s.id, s.restaurant_id, r.user_id
    FROM screens s
    JOIN restaurants r ON s.restaurant_id = r.id
    WHERE s.id IN (${placeholders})
  `).all(...screen_ids);

  if (rows.length !== screen_ids.length) {
    return res.status(404).json({ error: 'One or more screens not found' });
  }
  if (rows.some(s => s.user_id !== req.user.id)) {
    return res.status(403).json({ error: 'Not authorized to reorder these screens' });
  }
  const restaurantId = rows[0].restaurant_id;
  if (rows.some(s => s.restaurant_id !== restaurantId)) {
    return res.status(400).json({ error: 'All screens must belong to the same restaurant' });
  }

  const update = db.prepare('UPDATE screens SET sort_order = ? WHERE id = ?');
  const applyOrder = db.transaction((ids) => {
    ids.forEach((id, index) => update.run(index, id));
  });
  applyOrder(screen_ids);

  res.json({ success: true, restaurant_id: restaurantId });
});

// DELETE /api/screens/:id — delete screen (by UUID or slug)
router.delete('/:id', (req, res) => {
  const db = getDb();
  const screen = lookupScreenForWrite(db, req.params.id, req.user.id);
  if (!screen) {
    return res.status(404).json({ error: 'Screen not found' });
  }

  db.prepare('DELETE FROM menu_items WHERE screen_id = ?').run(screen.id);
  db.prepare('DELETE FROM schedules WHERE screen_id = ?').run(screen.id);
  db.prepare('DELETE FROM screens WHERE id = ?').run(screen.id);

  res.json({ success: true });
});

export default router;