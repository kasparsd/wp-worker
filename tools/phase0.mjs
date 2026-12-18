#!/usr/bin/env node
// Phase 0: where does a classic request spend its time? Median per boot phase over N warm requests.
import fs from 'node:fs';
import { request } from './lib/http.mjs';
import { median, round } from './lib/stats.mjs';
import { ROOT } from './lib/sh.mjs';

const N = Number(process.env.N ?? 300), WARM = 30;
const URIS = { front: '/', single: '/seed-post-3/', search: '/?s=needle-7', archive: '/category/alpha/', notfound: '/nope/' };
const out = { when: new Date().toISOString(), n: N, uris: {} };
for (const [name, uri] of Object.entries(URIS)) {
  const rows = [];
  for (let i = 0; i < N + WARM; i++) {
    const r = await request('classic', { path: '/lab-boot.php?uri=' + encodeURIComponent(uri) });
    if (i >= WARM) rows.push(JSON.parse(r.body.toString()));
  }
  const phases = Object.keys(rows[0].marks);
  const med = Object.fromEntries(phases.map((p) => [p, median(rows.map((r) => r.marks[p][0]))]));
  const rec = { total_ms: round(median(rows.map((r) => r.total_ms)), 3), queries: median(rows.map((r) => r.queries)), phases: {} };
  let prev = 0;
  for (const p of phases) { rec.phases[p] = { at_ms: round(med[p], 3), delta_ms: round(med[p] - prev, 3) }; prev = med[p]; }
  rec.boot_to_wp_loaded_ms = round(med.wp_loaded, 3);
  rec.boot_share = round(med.wp_loaded / rec.total_ms, 3);
  rec.to_after_setup_theme_ms = round(med.after_setup_theme, 3);
  rec.mem_wp_loaded_kb = round(median(rows.map((r) => r.marks.wp_loaded[1])) / 1024, 0);
  out.uris[name] = rec;
  console.log(name.padEnd(9), `total ${rec.total_ms}ms  boot→wp_loaded ${rec.boot_to_wp_loaded_ms}ms (${round(rec.boot_share * 100, 1)}%)  after_setup_theme ${rec.to_after_setup_theme_ms}ms  q=${rec.queries}`);
}
fs.mkdirSync(ROOT + '/results', { recursive: true });
fs.writeFileSync(ROOT + '/results/phase0-boot-profile.json', JSON.stringify(out, null, 2));
console.log('\nper-phase deltas (front):');
for (const [p, v] of Object.entries(out.uris.front.phases)) console.log(' ', p.padEnd(20), v.delta_ms);
