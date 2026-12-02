/**
 * Synchronised playback across two TVs (sync groups).
 *
 * Two screens that share a `sync_group` play as ONE timeline: the server owns a
 * persisted epoch anchor for the group, every TV derives
 *   target = ((serverNow - anchor_ms) % duration_ms)
 * and corrects its own drift. Each TV keeps its OWN animation file — that only
 * works when the files are the same length, so the server probes the real
 * duration of every member's file and refuses to pretend otherwise: members
 * that differ by more than TOLERANCE_MS produce a warning naming both
 * durations instead of silently drifting.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { probeMp4DurationMs } from './mediaDuration.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.join(__dirname, '..');

export const SYNC_TOLERANCE_MS = 100;

// path + mtime + size → probed duration (ms). Re-probing on every poll would
// mean re-reading each file's moov box every 12 seconds per screen.
const durationCache = new Map();

/** Map a stored video_url ('/uploads/x.mp4') to a file on disk. */
export function resolveVideoPath(videoUrl) {
  if (!videoUrl || typeof videoUrl !== 'string') return null;
  if (/^https?:\/\//i.test(videoUrl) || videoUrl.startsWith('data:')) return null;
  const clean = videoUrl.split('?')[0].split('#')[0];
  if (clean.startsWith('/uploads/')) return path.join(SERVER_ROOT, clean.slice(1));
  if (clean.startsWith('/')) return path.join(SERVER_ROOT, clean.slice(1));
  return path.join(SERVER_ROOT, 'uploads', clean);
}

/**
 * The real duration of a screen's video, in ms.
 * Probes the file first; only falls back to stored metadata if the file is
 * missing or not a parseable MP4.
 */
export function screenDurationMs(screen, template) {
  const videoUrl = (template && template.video_url) || (screen && screen.video_url);
  const filePath = resolveVideoPath(videoUrl);
  if (filePath) {
    try {
      const stat = fs.statSync(filePath);
      const key = `${filePath}:${stat.mtimeMs}:${stat.size}`;
      if (durationCache.has(key)) return durationCache.get(key);
      const probed = probeMp4DurationMs(filePath);
      if (probed && probed > 0) {
        const rounded = Math.round(probed);
        durationCache.set(key, rounded);
        return rounded;
      }
    } catch {
      // missing file → fall through to metadata
    }
  }
  const meta = Number(template && template.video_duration_ms);
  return Number.isFinite(meta) && meta > 0 ? Math.round(meta) : null;
}

/** The group's epoch anchor. Persisted: created once, never recomputed. */
export function getOrCreateAnchorMs(db, group) {
  db.prepare('INSERT OR IGNORE INTO sync_groups (name, anchor_ms) VALUES (?, ?)')
    .run(group, Date.now());
  const row = db.prepare('SELECT anchor_ms FROM sync_groups WHERE name = ?').get(group);
  return row ? Number(row.anchor_ms) : Date.now();
}

export function resetAnchorMs(db, group) {
  db.prepare('DELETE FROM sync_groups WHERE name = ?').run(group);
  return getOrCreateAnchorMs(db, group);
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return 'unknown';
  return `${(ms / 1000).toFixed(2)}s`;
}

/** All screens in a group with their probed durations. */
export function groupMembers(db, group) {
  const rows = db.prepare(`
    SELECT s.id, s.name, s.unique_slug, s.sort_order, s.created_at,
           t.video_url, t.video_duration_ms
    FROM screens s
    LEFT JOIN templates t ON s.template_id = t.id
    WHERE s.sync_group = ?
    ORDER BY s.sort_order ASC, s.created_at ASC
  `).all(group);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    slug: r.unique_slug,
    video_url: r.video_url || null,
    duration_ms: screenDurationMs(r, r),
  }));
}

/**
 * The `sync` object the TV PWA consumes:
 *   { group, anchor_ms, server_now, duration_ms, tolerance_ms,
 *     members, duration_mismatch, warning }
 */
export function buildSyncPayload(db, screen, template) {
  if (!screen || !screen.sync_group) return null;
  const group = screen.sync_group;
  const anchor_ms = getOrCreateAnchorMs(db, group);
  const members = groupMembers(db, group);
  const duration_ms = screenDurationMs(screen, template);

  const known = members.map((m) => m.duration_ms).filter((d) => Number.isFinite(d) && d > 0);
  const minMs = known.length ? Math.min(...known) : null;
  const maxMs = known.length ? Math.max(...known) : null;
  const duration_mismatch = known.length > 1 && (maxMs - minMs) > SYNC_TOLERANCE_MS;

  let warning = null;
  if (duration_mismatch) {
    const worst = members
      .filter((m) => Number.isFinite(m.duration_ms))
      .sort((a, b) => a.duration_ms - b.duration_ms);
    const pair = worst.length >= 2 ? `${worst[0].name} ${formatDuration(worst[0].duration_ms)} vs ${worst[worst.length - 1].name} ${formatDuration(worst[worst.length - 1].duration_ms)}` : `${formatDuration(minMs)} vs ${formatDuration(maxMs)}`;
    warning = `These screens play different-length videos (${pair}). Two TVs can only loop in step when both files are the same length — re-cut the videos to ${formatDuration(maxMs)} each.`;
  }

  return {
    group,
    anchor_ms,
    server_now: Date.now(),
    duration_ms,
    tolerance_ms: SYNC_TOLERANCE_MS,
    members,
    duration_mismatch,
    warning,
  };
}

/** Normalise an owner-supplied group name ('Left + Right' → 'left-right'). */
export function normalizeGroupName(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  return slug || null;
}
