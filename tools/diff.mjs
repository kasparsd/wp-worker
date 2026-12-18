#!/usr/bin/env node
// Differential test: same request script against classic FrankenPHP (oracle) and the worker (and optionally fpm).
// Usage: node tools/diff.mjs [--rounds=3] [--seed=1] [--vs=worker] [--layers=all] [--no-reset]
import fs from 'node:fs';
import { buildSteps, login, runSteps, normalize, normHeaders, isDelegated } from './lib/cases.mjs';
import { restartWorker } from './lib/worker.mjs';
import { ROOT, run } from './lib/sh.mjs';
import { waitFor } from './lib/http.mjs';

const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.split('=')[1] : d; };
const flag = (n) => process.argv.includes(`--${n}`);
const ROUNDS = Number(arg('rounds', 3)), SEED = Number(arg('seed', 1)), VS = arg('vs', 'worker'), LAYERS = arg('layers', 'all');

function rng(seed) { let s = seed >>> 0 || 1; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32); }
function shuffle(a, r) { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

if (!flag('no-reset')) {
  run('node', ['tools/lab.mjs', 'reset']);
  run('docker', ['compose', '-f', 'docker/compose.yml', 'restart', 'classic', 'fpm'], { cwd: ROOT });
}
const STRICT = process.argv.includes('--strict');
const W = arg('workers', ''); if (VS === 'worker') await restartWorker({ WP_WORKER_LAYERS: LAYERS, ...(W ? { LAB_WORKERS_FRONT: W, LAB_WORKERS_REST: W } : {}) });
await waitFor('classic'); await waitFor(VS);

const base = buildSteps();
const variants = ['classic', VS];
const sessions = {};
for (const v of variants) {
  sessions[v] = {};
  for (const who of ['admin', 'sub1', 'author1']) sessions[v][who] = await login(v, who);
}

const hits = {};
const report = { vs: VS, layers: LAYERS, rounds: ROUNDS, seed: SEED, total: 0, identical: 0, diffs: [], delegated: [] };
const r = rng(SEED);
for (let round = 0; round < ROUNDS; round++) {
  const steps = round === 0 ? base : shuffle(base, r);
  const res = {};
  for (const v of variants) res[v] = await runSteps(v, steps, sessions[v]);
  steps.forEach((st, i) => {
    const a = res.classic[i], b = res[VS][i];
    report.total++;
    const lo = isDelegated(st.id); const na = normalize(a.body, hits, lo, STRICT), nb = normalize(b.body, hits, lo, STRICT);
    const ha = JSON.stringify(normHeaders(a.headers)), hb = JSON.stringify(normHeaders(b.headers));
    const same = a.status === b.status && na === nb && ha === hb;
    if (same) { report.identical++; return; }
    let at = 0; while (at < na.length && na[at] === nb[at]) at++;
    report.diffs.push({ round, id: st.id, delegated: lo, prev: steps.slice(Math.max(0, i - 6), i).map((x) => x.id), classic: { status: a.status, len: na.length }, [VS]: { status: b.status, len: nb.length }, headersEqual: ha === hb, headers: ha === hb ? undefined : { classic: ha, [VS]: hb }, firstDiffAt: at, classicCtx: na.slice(Math.max(0, at - 80), at + 120), otherCtx: nb.slice(Math.max(0, at - 80), at + 120) });
  });
}
report.normalisationHits = hits;
report.delegatedToClassicRoute = [...new Set(buildSteps().filter((s) => isDelegated(s.id)).map((s) => s.id))];
report.workerServed = report.total - report.delegatedToClassicRoute.length * ROUNDS;
report.workerServedDiffs = report.diffs.filter((x) => !x.delegated).length;
fs.mkdirSync(`${ROOT}/results`, { recursive: true });
fs.writeFileSync(`${ROOT}/results/diff-${VS}-${LAYERS}${STRICT ? '-strict' : ''}.json`, JSON.stringify(report, null, 2));
console.log(`differential classic vs ${VS} (layers=${LAYERS}): ${report.identical}/${report.total} identical, ${report.diffs.length} differing`);
const byId = new Map(); report.diffs.forEach((d) => byId.set(d.id, (byId.get(d.id) ?? 0) + 1));
for (const [id, c] of byId) console.log(`  x${c}  ${id}`);
console.log(`worker-served requests: ${report.workerServed}, differing: ${report.workerServedDiffs}`);
console.log('normalisation rule hits:', JSON.stringify(hits));
console.log(`(${report.delegatedToClassicRoute.length} steps are served by the classic route inside the worker variant, not by the worker)`);
