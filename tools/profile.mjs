#!/usr/bin/env node
// Where does the remaining per-request time go in the worker? Sampling profile (Excimer, 0.5 ms) over N warm requests.
// Usage: node tools/profile.mjs [--path=/] [--n=400]
import fs from 'node:fs';
import { restartWorker } from './lib/worker.mjs';
import { request } from './lib/http.mjs';
import { ROOT } from './lib/sh.mjs';
import { round } from './lib/stats.mjs';
const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.split('=')[1] : d; };
const PATH = arg('path', '/'), N = Number(arg('n', 400));
await restartWorker({ WP_WORKER_PROFILE: '1', WP_WORKER_STATS: '1', LAB_WORKERS_FRONT: '1', LAB_WORKERS_REST: '1' });
for (let i = 0; i < 60; i++) await request('worker', { path: PATH });
await request('worker', { path: '/__wpw/profile' }); // discard warm-up samples
for (let i = 0; i < N; i++) await request('worker', { path: PATH });
const j = JSON.parse((await request('worker', { path: '/__wpw/profile' })).body.toString());
const total = j.samples;
const rows = Object.entries(j.byFunction).map(([name, v]) => ({ name, self: v.self, inclusive: v.inclusive }));
const top = (key, k) => rows.sort((a, b) => b[key] - a[key]).slice(0, k).map((r) => `${String(round((100 * r[key]) / total, 1)).padStart(5)}%  ${r.name}`);
const st = JSON.parse((await request('worker', { path: '/__wpw/stats' })).body.toString());
const out = { path: PATH, requests: j.requests, samples: total, phases_ms_per_req: st.timing_ms_per_req, topInclusive: rows.sort((a, b) => b.inclusive - a.inclusive).slice(0, 40).map((r) => ({ ...r, pct: round((100 * r.inclusive) / total, 1) })), topSelf: rows.sort((a, b) => b.self - a.self).slice(0, 30).map((r) => ({ ...r, pct: round((100 * r.self) / total, 1) })) };
fs.writeFileSync(`${ROOT}/results/profile-worker${PATH === '/' ? '-front' : '-' + PATH.replace(/\W+/g, '_')}.json`, JSON.stringify(out, null, 2));
fs.writeFileSync(`${ROOT}/results/profile-worker${PATH === '/' ? '-front' : '-' + PATH.replace(/\W+/g, '_')}.collapsed`, j.collapsed);
console.log('phases ms/req', JSON.stringify(st.timing_ms_per_req));
console.log('\ninclusive (top 28):\n' + top('inclusive', 28).join('\n'));
console.log('\nself (top 18):\n' + top('self', 18).join('\n'));
