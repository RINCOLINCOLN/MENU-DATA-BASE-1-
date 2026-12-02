/**
 * Drift evidence — two headless browsers, two DIFFERENT videos of identical
 * length, sampled against the same wall clock while both play.
 *
 *   node server/e2e/sync-drift-evidence.mjs
 *   DURATION_MS=45000 node server/e2e/sync-drift-evidence.mjs
 *
 * Needs the live server (:3000) and the seeded demo pair
 * (node server/db/make-sync-demo.cjs). Writes drift.json + screenshots to
 * /home/team/shared/owner-proof/tv-sync/.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const DURATION_MS = Number(process.env.DURATION_MS || 42000);
const OUT_DIR = process.env.OUT_DIR || '/home/team/shared/owner-proof/tv-sync';
const PAIR = [
  { session: 'sync-left', slug: process.env.LEFT_SLUG || 'sync-left-tv' },
  { session: 'sync-right', slug: process.env.RIGHT_SLUG || 'sync-right-tv' },
];
fs.mkdirSync(OUT_DIR, { recursive: true });

const ab = (args) => execFileSync('agent-browser', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
const sleep = (ms) => execFileSync('sleep', [String(ms / 1000)]);

const PROBE = `(function(){var v=document.getElementById('menu-video');return JSON.stringify({w:Date.now(),t:v?v.currentTime:null,d:v?v.duration:null,r:v?v.playbackRate:null,paused:v?v.paused:null});})()`;

function probe(session) {
  const raw = ab(['--session', session, 'eval', PROBE]);
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0) return null;
  try {
    const inner = JSON.parse(raw.slice(start, end + 1));   // eval prints a JSON string
    return typeof inner === 'string' ? JSON.parse(inner) : inner;
  } catch {
    return null;
  }
}

const wrap = (v, d) => {
  let x = v % d;
  if (x > d / 2) x -= d;
  if (x < -d / 2) x += d;
  return x;
};

function main() {
  console.log(`Opening ${PAIR[0].slug} + ${PAIR[1].slug} …`);
  PAIR.forEach((s) => ab(['--session', s.session, 'open', `${BASE}/tv/?slug=${s.slug}`]));
  sleep(12000); // boot, buffer, first clock sample, SW install

  const left = [];
  const right = [];
  const started = Date.now();
  while (Date.now() - started < DURATION_MS) {
    const a = probe(PAIR[0].session);
    const b = probe(PAIR[1].session);
    if (a && !a.paused && a.t !== null) left.push(a);
    if (b && !b.paused && b.t !== null) right.push(b);
    sleep(600);
  }

  const durationMs = (left[0]?.d || 20) * 1000;
  const drifts = [];
  let i = 0;
  for (const l of left) {
    while (i + 1 < right.length && Math.abs(right[i + 1].w - l.w) <= Math.abs(right[i].w - l.w)) i += 1;
    const r = right[i];
    if (!r || Math.abs(r.w - l.w) > 900) continue;
    // Extrapolate both positions to the left sample's instant.
    const at = l.w;
    const posL = ((((l.t + (at - l.w) / 1000) % (durationMs / 1000)) + durationMs / 1000) % (durationMs / 1000)) * 1000;
    const posR = ((((r.t + (at - r.w) / 1000) % (durationMs / 1000)) + durationMs / 1000) % (durationMs / 1000)) * 1000;
    drifts.push({ at, driftMs: Math.round(wrap(posL - posR, durationMs)), leftRate: l.r, rightRate: r.r });
  }

  let boundaries = 0;
  for (const stream of [left, right]) {
    for (let k = 1; k < stream.length; k += 1) if (stream[k].t + 0.5 < stream[k - 1].t) boundaries += 1;
  }

  const abs = drifts.map((d) => Math.abs(d.driftMs)).sort((a, b) => a - b);
  const mean = abs.length ? abs.reduce((a, b) => a + b, 0) / abs.length : null;
  const stats = {
    samples: drifts.length,
    durationMs,
    windowMs: Date.now() - started,
    loopBoundaries: boundaries,
    maxAbsDriftMs: abs.length ? abs[abs.length - 1] : null,
    meanAbsDriftMs: mean === null ? null : Math.round(mean * 10) / 10,
    p95AbsDriftMs: abs.length ? abs[Math.floor(abs.length * 0.95)] : null,
    rateChanges: [...new Set(drifts.map((d) => d.leftRate))],
  };

  fs.writeFileSync(path.join(OUT_DIR, 'drift.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), base: BASE, pair: PAIR, stats, drifts }, null, 2));

  for (const s of PAIR) {
    ab(['--session', s.session, 'eval', '__toggleDebug()']);
    sleep(800);
    ab(['--session', s.session, 'screenshot', path.join(OUT_DIR, `${s.slug}.png`)]);
  }

  console.log(JSON.stringify(stats, null, 2));
}

main();
