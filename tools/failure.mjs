#!/usr/bin/env node
// Failure-recovery gate: kill DB connections mid-run, drop idle connections, take the DB down, and verify the worker
// reconnects or restarts cleanly, then serves bytes identical to classic again.
import fs from 'node:fs';
import { request, waitFor } from './lib/http.mjs';
import { restartWorker } from './lib/worker.mjs';
import { normalize } from './lib/cases.mjs';
import { dc, mysql, sleep, ROOT, run } from './lib/sh.mjs';

run('node', ['tools/lab.mjs', 'reset']);
run('docker', ['compose', '-f', 'docker/compose.yml', 'restart', 'classic'], { cwd: ROOT });
await restartWorker({ WP_WORKER_LAYERS: 'all', WP_WORKER_STATS: '1', LAB_WORKERS_FRONT: '2', LAB_WORKERS_REST: '2' });
await waitFor('classic');

const bootIds = async () => {
  const s = new Set();
  for (let i = 0; i < 100; i++) { const r = await request('worker', { path: i % 2 ? '/__wpw/stats' : '/wp-json/__wpw/stats' }).catch(() => null); if (r?.status === 200) s.add(JSON.parse(r.body.toString()).bootId); }
  return s;
};
const PATHS = ['/', '/seed-post-3/', '/wp-json/wp/v2/posts', '/?s=needle-7', '/category/alpha/'];
const hits = {};
const same = async (p) => { const [a, b] = await Promise.all([request('classic', { path: p }), request('worker', { path: p })]); return a.status === b.status && normalize(a.body, hits) === normalize(b.body, hits); };
const killAll = () => mysql("SELECT GROUP_CONCAT(CONCAT('KILL ',id) SEPARATOR ';') FROM information_schema.processlist WHERE user='wp'").stdout.trim();
const doKill = () => { const sql = killAll(); if (sql && sql !== 'NULL') mysql(sql + ';'); return sql ? sql.split(';').length : 0; };

const result = { phases: {} };
const before = await bootIds();
for (const p of PATHS) if (!(await same(p))) throw new Error('baseline mismatch ' + p);

// 1. kill all DB connections between requests
let killed = doKill();
const after1 = [];
for (let i = 0; i < 30; i++) { const r = await request('worker', { path: PATHS[i % PATHS.length] }); after1.push(r.status); }
result.phases.killBetweenRequests = { connectionsKilled: killed, statusesAfter: count(after1), cleanAfter: (await Promise.all(PATHS.map(same))).every(Boolean) };

// 2. idle timeout: server drops idle connections (wait_timeout=2)
mysql('SET GLOBAL wait_timeout=2');
await sleep(4500);
const after2 = [];
for (let i = 0; i < 20; i++) { const r = await request('worker', { path: PATHS[i % PATHS.length] }); after2.push(r.status); }
mysql('SET GLOBAL wait_timeout=28800');
result.phases.idleTimeoutDrop = { statusesAfter: count(after2), cleanAfter: (await Promise.all(PATHS.map(same))).every(Boolean) };

// 3. kill connections repeatedly while a concurrent burst is in flight
const burstStatus = [];
let stop = false;
const killer = (async () => { while (!stop) { doKill(); await sleep(120); } })();
await Promise.all(Array.from({ length: 12 }, async (_, w) => { for (let i = 0; i < 25; i++) { const r = await request('worker', { path: PATHS[(i + w) % PATHS.length] }).catch(() => ({ status: 0 })); burstStatus.push(r.status); } }));
stop = true; await killer;
await sleep(500);
const after3 = [];
for (let i = 0; i < 20; i++) { const r = await request('worker', { path: PATHS[i % PATHS.length] }); after3.push(r.status); }
result.phases.killDuringBurst = { requests: burstStatus.length, statusesDuring: count(burstStatus), statusesAfter: count(after3), cleanAfter: (await Promise.all(PATHS.map(same))).every(Boolean) };

// 4. full DB outage
dc(['stop', 'db']);
const down = [], downErrors = new Set();
for (let i = 0; i < 12; i++) { const r = await request('worker', { path: PATHS[i % PATHS.length] }).catch((e) => { downErrors.add(e.message); return { status: 0 }; }); down.push(r.status); }
const t0 = Date.now();
dc(['start', 'db']);
let recovered = null;
for (let i = 0; i < 120; i++) { const r = await request('worker', { path: '/' }).catch(() => ({ status: 0 })); if (r.status === 200) { recovered = (Date.now() - t0) / 1000; break; } await sleep(500); }
const after4 = [];
for (let i = 0; i < 20; i++) { const r = await request('worker', { path: PATHS[i % PATHS.length] }).catch(() => ({ status: 0 })); after4.push(r.status); }
result.phases.dbOutage = { statusesWhileDown: count(down), errorsWhileDown: [...downErrors], secondsUntilFirst200AfterDbStart: recovered, statusesAfter: count(after4), cleanAfter: (await Promise.all(PATHS.map(same))).every(Boolean) };

const afterIds = await bootIds();
result.workerBootsBefore = [...before].length; result.workerBootsAfter = [...afterIds].length;
result.workersRestartedAtLeastOnce = [...afterIds].some((x) => !before.has(x));
result.pass = Object.values(result.phases).every((p) => p.cleanAfter) && !Object.values(result.phases).some((p) => (p.statusesAfter[500] ?? 0) + (p.statusesAfter[0] ?? 0) > 0);
fs.writeFileSync(`${ROOT}/results/gate4-failure-recovery.json`, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 1));
console.log(result.pass ? 'PASS' : 'FAIL');
function count(a) { const o = {}; for (const x of a) o[x] = (o[x] ?? 0) + 1; return o; }
