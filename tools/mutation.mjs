#!/usr/bin/env node
// Mutation test of the reset: disable ONE restore step at a time (WP_WORKER_MUTATE) and require the gates to notice.
// A gate that stays green with a step disabled does not prove that step is covered. Control (no mutation) must pass.
// Usage: node tools/mutation.mjs [--only=a,b] [--n=300]
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { ROOT } from './lib/sh.mjs';
const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.split('=')[1] : d; };
const N = arg('n', '300');
const ALL = ['', 'hooks', 'globals', 'graph', 'cstatics', 'fstatics', 'identity', 'cache'];
const ONLY = arg('only', '');
const MUT = ONLY ? ONLY.split(',') : ALL;
const KEEP = ['results/gate2-isolation.json', 'results/diff-worker-all.json', 'results/gate1-differential.json'];
const saved = Object.fromEntries(KEEP.filter((f) => fs.existsSync(`${ROOT}/${f}`)).map((f) => [f, fs.readFileSync(`${ROOT}/${f}`)]));
const sh = (args, env) => spawnSync('node', args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 1 << 28 });
const out = [];
try {
  for (const m of MUT) {
    const env = { WP_WORKER_MUTATE: m, LAB_WORKERS_FRONT: '1', LAB_WORKERS_REST: '1' };
    const iso = sh(['tools/isolation.mjs', `--n=${N}`, '--cn=300'], env);
    const isoFail = Number((iso.stdout.match(/(\d+) (?:failure|leak)/i) || [])[1] ?? NaN);
    const df = sh(['tools/diff.mjs', '--rounds=2', '--seed=5'], env);
    const dm = df.stdout.match(/: (\d+)\/(\d+) identical, (\d+) differing/);
    const row = { mutation: m || '(control: nothing disabled)', isolationExit: iso.status, isolationFailuresReported: Number.isNaN(isoFail) ? null : isoFail, differentialDiffering: dm ? Number(dm[3]) : null, differentialTotal: dm ? Number(dm[2]) : null };
    row.detected = iso.status !== 0 || (row.differentialDiffering ?? 0) > 0;
    out.push(row);
    console.log(JSON.stringify(row));
  }
} finally {
  for (const [f, b] of Object.entries(saved)) fs.writeFileSync(`${ROOT}/${f}`, b);
}
const res = { when: new Date().toISOString(), n: Number(N), rows: out, controlPasses: out[0]?.mutation.startsWith('(control') ? !out[0].detected : null, undetected: out.filter((r) => r.mutation && !r.mutation.startsWith('(control') && !r.detected).map((r) => r.mutation) };
fs.writeFileSync(`${ROOT}/results/mutation-tests.json`, JSON.stringify(res, null, 2));
console.log('undetected mutations:', res.undetected.length ? res.undetected.join(', ') : 'none');
