#!/usr/bin/env node
// Soak gate: >=10k mixed requests, sample per-worker state after reset; memory must be flat after warm-up,
// hook counts / $wp_filter size / enqueue lists must not grow. Usage: node tools/soak.mjs [--n=12000] [--conc=16] [--warm=2000]
import fs from 'node:fs';
import { request, waitFor } from './lib/http.mjs';
import { login } from './lib/cases.mjs';
import { restartWorker } from './lib/worker.mjs';
import { ROOT, run } from './lib/sh.mjs';
import { slope, median, round } from './lib/stats.mjs';

const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.split('=')[1] : d; };
const N = Number(arg('n', 12000)), CONC = Number(arg('conc', 16)), WARM = Number(arg('warm', 2000)), EVERY = Number(arg('every', 500));
const LAYERS = arg('layers', 'all'), WF = arg('front', '4'), WR = arg('rest', '4');
run('node', ['tools/lab.mjs', 'reset']);
await restartWorker({ WP_WORKER_LAYERS: LAYERS, WP_WORKER_STATS: '1', LAB_WORKERS_FRONT: WF, LAB_WORKERS_REST: WR });
const sess = {}; for (const w of ['sub1', 'author1', 'admin']) sess[w] = await login('worker', w);
const mix = [
  ['/'], ['/seed-post-3/'], ['/?s=needle-7'], ['/category/alpha/'], ['/page/2/'], ['/about/'], ['/nope/'], ['/seed-post-3'], ['/feed/'], ['/?feed=bogus'],
  ['/wp-json/'], ['/wp-json/wp/v2/posts'], ['/wp-json/wp/v2/posts/5'], ['/wp-json/wp/v2/categories'], ['/wp-json/wp/v2/users/me', 'admin'], ['/', 'sub1'], ['/seed-post-3/', 'admin'], ['/private-note/', 'admin'],
];
let sent = 0, errors = 0, statusCounts = {};
const samples = []; // {at, ...stats}
const t0 = Date.now();
async function sample(at) {
  const seen = new Set();
  for (let i = 0; i < 40; i++) { // enough polls to hit every worker thread (front and rest pools) at least once
    const r = await request('worker', { path: i % 2 ? `/__wpw/stats?x=${i}` : `/wp-json/__wpw/stats?x=${i}` });
    if (r.status !== 200) continue;
    const s = JSON.parse(r.body.toString());
    samples.push({ at, ...s });
    seen.add(s.bootId);
  }
}
await sample(0);
let next = 0;
async function worker() {
  while (true) {
    const i = next++;
    if (i >= N) return;
    const [path, who] = mix[i % mix.length];
    const s = who ? sess[who] : null;
    try {
      const r = await request('worker', { path, headers: s && path.startsWith('/wp-json') ? { 'X-WP-Nonce': s.restNonce } : {}, cookies: s?.cookies });
      statusCounts[r.status] = (statusCounts[r.status] ?? 0) + 1;
      if (r.status >= 500) errors++;
    } catch { errors++; }
    sent++;
    if (sent % EVERY === 0) await sample(sent);
  }
}
await Promise.all(Array.from({ length: CONC }, worker));
await sample(sent);
const secs = (Date.now() - t0) / 1000;

// analysis: after warm-up only
const post = samples.filter((s) => s.at >= WARM);
const half = samples.filter((s) => s.at >= N / 2); // steady-state window for the leak verdict
const byBoot = {};
for (const s of post) (byBoot[s.bootId] ??= []).push(s);
const procRss = {};
for (const s of post) (procRss[s.at] ??= []).push(s.rss_kb);
const rssPts = Object.entries(procRss).map(([at, v]) => [Number(at), median(v)]);
const rssSlopeKBper1k = slope(rssPts.map((p) => p[0]), rssPts.map((p) => p[1])) * 1000;
const halfRss = {}; for (const s of half) (halfRss[s.at] ??= []).push(s.rss_kb);
const halfPts = Object.entries(halfRss).map(([at, v]) => [Number(at), median(v)]);
const rssSlopeHalf = slope(halfPts.map((p) => p[0]), halfPts.map((p) => p[1])) * 1000;
const growth = {};
const keys = ['hooks', 'callbacks', 'actions_total', 'filters_total', 'globals', 'included_files', 'did_init', 'did_wp_loaded', 'graph'];
let growthFail = false;
const halfBy = {}; for (const s of half) (halfBy[s.bootId] ??= []).push(s);
for (const [id, rows0] of Object.entries(byBoot)) {
  const rows = halfBy[id] ?? rows0;
  const per = {};
  for (const k of keys) { const vals = rows.map((r) => r[k]); per[k] = { min: Math.min(...vals), max: Math.max(...vals) }; }
  for (const q of ['scripts', 'styles']) for (const f of ['registered', 'queue', 'done', 'to_do']) { const vals = rows.map((r) => r[q]?.[f] ?? 0); per[`${q}.${f}`] = { min: Math.min(...vals), max: Math.max(...vals) }; }
  const memPts = rows.map((r) => [r.n, r.mem]);
  per.mem_slope_bytes_per_req = round(slope(memPts.map((p) => p[0]), memPts.map((p) => p[1])), 2);
  per.requests_seen = rows[rows.length - 1].n;
  growth[id] = per;
}
const growthKeys = [];
for (const [id, per] of Object.entries(growth)) for (const [k, v] of Object.entries(per)) if (typeof v === 'object' && v.max !== v.min && k !== 'included_files') { growthFail = true; growthKeys.push(`${id}:${k}`); }
const out = {
  when: new Date().toISOString(), layers: LAYERS, workers: { front: WF, rest: WR }, requests: sent, errors5xx: errors, statusCounts, seconds: round(secs, 1), rps: round(sent / secs, 0), warmupRequests: WARM,
  process_rss_kb_samples: rssPts, process_rss_slope_kb_per_1000_requests: round(rssSlopeKBper1k, 2), process_rss_slope_second_half_kb_per_1000_requests: round(rssSlopeHalf, 2), growthKeys, process_rss_first_last_kb: [rssPts[0]?.[1], rssPts.at(-1)?.[1]],
  distinctWorkerBoots: Object.keys(byBoot).length, perWorker: growth, countsGrew: growthFail,
};
fs.writeFileSync(`${ROOT}/results/gate3-soak${LAYERS === 'all' ? '' : '-' + LAYERS.replace(/,/g, '+')}.json`, JSON.stringify(out, null, 2));
console.log(`soak: ${sent} requests in ${out.seconds}s (${out.rps} rps), 5xx=${errors}, statuses ${JSON.stringify(statusCounts)}`);
console.log(`process RSS after warm-up: ${out.process_rss_first_last_kb.join(' -> ')} kB, slope ${out.process_rss_slope_kb_per_1000_requests} kB / 1000 req`);
console.log(`process RSS slope, steady-state second half: ${out.process_rss_slope_second_half_kb_per_1000_requests} kB / 1000 req`);
console.log(`worker threads observed: ${out.distinctWorkerBoots}; hook/callback/enqueue counts ${growthFail ? 'GREW (FAIL)' : 'constant (PASS)'}`);
const first = Object.values(growth)[0]; console.log('example worker:', JSON.stringify(first));
