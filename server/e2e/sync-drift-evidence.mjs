/**
 * Drift evidence for synchronised playback — two headless browsers, two
 * DIFFERENT videos of identical length, sampled at the same time.
 *
 *   node server/e2e/sync-drift-evidence.mjs            # 45 s run
 *   DURATION_MS=60000 node server/e2e/sync-drift-evidence.mjs
 *
 * Requires the live server on :3000 (bash scripts/startup.sh) and the demo pair
 * seeded (node server/db/make-sync-demo.cjs). Writes drift.json + screenshots
 * into /home/team/shared/owner-proof/tv-sync/.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const DURATION_MS = Number(process.env.DURATION_MS || 45000);
const OUT_DIR = process.env.OUT_DIR || '/home/team/shared/owner-proof/tv-sync';
const PAIR = [
  { session: 'sync-left', slug: process.env.LEFT_SLUG || 'sync-left-tv' },
  { session: 'sync-right', slug: process.env.RIGHT_SLUG || 'sync-right-tv' },
];

fs.mkdirSync(OUT_DIR, { recursive: true });

const ab = (args) =>
  execFileSync('agent-browser', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });

function open(s) {
  ab(['--session', s.session, 'open', `${BASE}/tv/?slug=${s.slug}`]);
}

/** Start an in-page sampler (100 ms) that also records the sync engine state. */
function startSampler(s) {
  const js = `
    (function(){
      window.__samples = [];
      if (window.__sampTimer) clearInterval(window.__sampTimer);
      window.__sampTimer = setInterval(function(){
        var v = document.getElementById('menu-video');
        if (!v) return;
        window.__samples.push({
          w: Date.now(),
          t: v.currentTime,
          r: v.playbackRate,
          d: v.duration,
          paused: v.paused
        });
      }, 100);
      return 'started';
    })()`;
  ab(['--session', s.session, 'eval', js]);
}

/** Drain the samples collected since the last read. */
function readSamples(s) {
  const js = `
    (function(){
      var out = window.__samples ? window.__samples.splice(0, window.__samples.length) : [];
      return JSON.stringify({ samples: out, dbg: window.__syncDebug ? window.__syncDebug() : null });
    })()`;
  const raw = ab(['--session', s.session, 'eval', js]);
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end < 0) return { samples: [], dbg: null };
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return { samples: [], dbg: null };
  }
}

const wrap = (v, d) => {
  let x = v % d;
  if (x > d / 2) x -= d;
  if (x < -d / 2) x += d;
  return x;
};

function positionAt(sample, atMs, durationMs) {
  // Position of the video at wall-clock `atMs`, extrapolated from the sample.
  const dt = (atMs - sample.w) / 1000;
  let p = sample.t + dt;
  p = ((p % (durationMs / 1000)) + durationMs / 1000) % (durationMs / 1000);
  return p * 1000;
}

function main() {
  console.log(`Opening ${PAIR[0].slug} and ${PAIR[1].slug} …`);
  PAIR.forEach(open);
  // Let the shell boot, the video buffer and the sync engine take its first
  // clock sample (the SW may also install/reload on first visit).
  execFileSync('sleep', ['12']);
  PAIR.forEach(startSampler);

  const runs = { [PAIR[0].session]: [], [PAIR[1].session]: [] };
  const dbgLast = {};
  const started = Date.now();
  while (Date.now() - started < DURATION_MS) {
    for (const s of PAIR) {
      const res = readSamples(s);
      runs[s.session].push(...res.samples);
      if (res.dbg) dbgLast[s.session] = res.dbg;
    }
    execFileSync('sleep', ['2']);
  }
  PAIR.forEach((s) => ab(['--session', s.session, 'eval', 'clearInterval(window.__sampTimer); "stopped"']));

  const left = runs[PAIR[0].session].filter((x) => !x.paused);
  const right = runs[PAIR[1].session].filter((x) => !x.paused);
  const durationMs = (left[0] && left[0].d ? left[0].d : 20) * 1000;

  // Pair every left sample with the nearest right sample in wall-clock time and
  // compare both videos' positions at that instant.
  const drifts = [];
  let i = 0;
  for (const l of left) {
    while (i + 1 < right.length && Math.abs(right[i + 1].w - l.w) <= Math.abs(right[i].w - l.w)) i += 1;
    const r = right[i];
    if (!r || Math.abs(r.w - l.w) > 400) continue;
    const at = l.w;
    const drift = wrap(positionAt(l, at, durationMs) - positionAt(r, at, durationMs), durationMs);
    drifts.push({ at, driftMs: Math.round(drift), leftRate: l.r, rightRate: r.r });
  }

  // Loop boundaries actually crossed during the run (either TV wrapping).
  const boundaries = [];
  for (const stream of [left, right]) {
    for (let k = 1; k < stream.length; k += 1) {
      if (stream[k].t + 0.5 < stream[k - 1].t) boundaries.push(stream[k].w);
    }
  }

  const abs = drifts.map((d) => Math.abs(d.driftMs)).sort((a, b) => a - b);
  const mean = abs.length ? abs.reduce((a, b) => a + b, 0) / abs.length : null;
  const stats = {
    samples: drifts.length,
    durationMs,
    windowMs: DURATION_MS,
    loopBoundaries: boundaries.length,
    maxAbsDriftMs: abs.length ? abs[abs.length - 1] : null,
    meanAbsDriftMs: mean === null ? null : Math.round(mean * 10) / 10,
    p95AbsDriftMs: abs.length ? abs[Math.floor(abs.length * 0.95)] : null,
    seeks: dbgLast[PAIR[0].session]?.seeks,
    nudges: dbgLast[PAIR[0].session]?.nudges,
    group: dbgLast[PAIR[0].session]?.group,
    debug: dbgLast,
  };

  const out = { generatedAt: new Date().toISOString(), base: BASE, pair: PAIR, stats, drifts };
  fs.writeFileSync(path.join(OUT_DIR, 'drift.json'), JSON.stringify(out, null, 2));

  for (const s of PAIR) {
    ab(['--session', s.session, 'eval', '__toggleDebug()']);
    execFileSync('sleep', ['1']);
    ab(['--session', s.session, 'screenshot', path.join(OUT_DIR, `${s.slug}.png`)]);
  }

  console.log(JSON.stringify(stats, null, 2));
  console.log(`wrote ${OUT_DIR}/drift.json and screenshots`);
}

main();
