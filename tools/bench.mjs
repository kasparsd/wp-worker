#!/usr/bin/env node
// Benchmark: classic FrankenPHP vs classic nginx+PHP-FPM vs worker. oha runs in a container on the compose network.
// Usage: node tools/bench.mjs [--runs=3] [--secs=15] [--warm=5] [--conc=1,32,128] [--endpoints=front,rest] [--variants=classic,fpm,worker] [--threads=8]
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dc, run, sleep, ROOT } from './lib/sh.mjs';
import { restartWorker } from './lib/worker.mjs';
import { request, waitFor } from './lib/http.mjs';
import { median, round } from './lib/stats.mjs';

const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.split('=')[1] : d; };
const RUNS = Number(arg('runs', 3)), SECS = Number(arg('secs', 15)), WARM = Number(arg('warm', 5));
const CONC = arg('conc', '1,32,128').split(',').map(Number);
const ENDPOINTS = arg('endpoints', 'front,rest').split(',');
const VARIANTS = arg('variants', 'classic,fpm,worker').split(',');
const T = arg('threads', '8'); // PHP threads / FPM children / worker threads serving the endpoint, identical everywhere
const TAG = arg('tag', 'bench');
const PATHS = { front: '/', rest: '/wp-json/wp/v2/posts', shop: '/shop/', product: '/product/lab-product-03/', storeapi: '/wp-json/wc/store/v1/products' }; // shop/product/storeapi need the store DB (LAB_DB_SUFFIX=_woo)
const HOSTS = { classic: 'classic', worker: 'worker', fpm: 'nginx' };
const CG = ['/sys/fs/cgroup/cpu.stat', '/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory.peak'];

const cid = (svc) => dc(['ps', '-q', svc]).stdout.trim();
const cg = (svc) => {
  const id = cid(svc); if (!id) return null;
  const r = run('docker', ['exec', id, 'sh', '-c', 'cat /sys/fs/cgroup/cpu.stat; echo MEM $(cat /sys/fs/cgroup/memory.current); echo PEAK $(cat /sys/fs/cgroup/memory.peak 2>/dev/null)']).stdout;
  const g = (k) => Number((new RegExp(`^${k} (\\d+)`, 'm').exec(r) ?? [])[1] ?? NaN);
  return { usage_usec: g('usage_usec'), mem: g('MEM'), peak: g('PEAK') };
};
const svcsOf = (v) => (v === 'fpm' ? ['nginx', 'fpm'] : [v]);

function oha(host, path, c, secs) {
  const name = `lg-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
  const p = spawnSync('docker', ['run', '--name', name, '--network', 'wpw_default', 'ghcr.io/hatoo/oha:latest', '-z', `${secs}s`, '-c', String(c), '--no-tui', '--output-format', 'json', '-H', 'Host: wp.test', '-H', 'Accept-Encoding: identity', `http://${host}${path}`], { encoding: 'utf8', maxBuffer: 1 << 26 });
  run('docker', ['rm', '-f', name]);
  if (p.status !== 0) throw new Error('oha failed: ' + p.stderr);
  return JSON.parse(p.stdout);
}
/** Run oha and sample its CPU% while it runs (to answer "is the load generator the bottleneck"). */
async function ohaWithLoadgenCpu(host, path, c, secs) {
  const name = `lg-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
  const ps = spawnSync('docker', ['run', '-d', '--name', name, '--network', 'wpw_default', 'ghcr.io/hatoo/oha:latest', '-z', `${secs}s`, '-c', String(c), '--no-tui', '--output-format', 'json', '-H', 'Host: wp.test', '-H', 'Accept-Encoding: identity', `http://${host}${path}`], { encoding: 'utf8' });
  if (ps.status !== 0) throw new Error(ps.stderr);
  const cpu = [];
  await sleep(Math.min(3000, secs * 300));
  for (let i = 0; i < 3; i++) { const s = run('docker', ['stats', '--no-stream', '--format', '{{.CPUPerc}}', name]).stdout.trim().replace('%', ''); if (s) cpu.push(Number(s)); await sleep(Math.max(500, (secs * 1000) / 6)); }
  run('docker', ['wait', name]);
  const out = run('docker', ['logs', name]).stdout;
  run('docker', ['rm', '-f', name]);
  return { json: JSON.parse(out), loadgenCpuPct: cpu.length ? median(cpu) : null };
}

async function probe(v) { const r = await request(v === 'fpm' ? 'fpm' : v, { path: '/lab-probe.php' }); return JSON.parse(r.body.toString()); }

const results = { when: new Date().toISOString(), host: { note: 'Docker Desktop VM on macOS (arm64); NOT a bare-metal Linux box', vmCpus: Number(run('docker', ['info', '--format', '{{.NCPU}}']).stdout), appCpuLimit: process.env.LAB_APP_CPUS ?? '3' }, config: { RUNS, SECS, WARM, CONC, threads: T, oha: 'ghcr.io/hatoo/oha 1.17.0' }, opcache: {}, ceiling: {}, runs: [] };

for (const ep of ENDPOINTS) {
  for (const v of VARIANTS) {
    // (re)configure variant
    if (v === 'worker') await restartWorker({ WP_WORKER_LAYERS: 'all', LAB_WORKERS_FRONT: ep !== 'rest' && ep !== 'storeapi' ? T : '1', LAB_WORKERS_REST: ep === 'rest' || ep === 'storeapi' ? T : '1', LAB_THREADS_TOTAL: String(Number(T) + 6) });
    else dc(['up', '-d', '--force-recreate', '--no-deps', ...svcsOf(v)], { env: { ...process.env, LAB_THREADS: T } });
    await waitFor(v, { path: PATHS[ep], tries: 90 });
    results.opcache[v] = await probe(v);
    // sanity: endpoint answers 200 and sizes
    const sane = await request(v, { path: PATHS[ep] });
    if (sane.status !== 200) throw new Error(`${v} ${ep} -> ${sane.status}`);
    if (!results.ceiling[v]) { /* ceiling measured once per variant below */ }
    for (const c of CONC) {
      const samples = [];
      for (let run_ = 0; run_ < RUNS; run_++) {
        oha(HOSTS[v], PATHS[ep], Math.min(c, 32), WARM); // warm-up, discarded
        const before = Object.fromEntries(svcsOf(v).map((s) => [s, cg(s)]));
        const { json, loadgenCpuPct } = await ohaWithLoadgenCpu(HOSTS[v], PATHS[ep], c, SECS);
        const after = Object.fromEntries(svcsOf(v).map((s) => [s, cg(s)]));
        const sd = json.statusCodeDistribution ?? {};
        const total = Object.values(sd).reduce((a, b) => a + b, 0);
        const ok = sd['200'] ?? 0;
        const cpuUsec = svcsOf(v).reduce((a, s) => a + (after[s].usage_usec - before[s].usage_usec), 0);
        const lp = json.latencyPercentiles ?? {};
        samples.push({
          rps: json.summary.requestsPerSec, successRate: json.summary.successRate, total, non200: total - ok,
          p50_ms: lp.p50 * 1000, p95_ms: lp.p95 * 1000, p99_ms: lp.p99 * 1000, avg_ms: json.summary.average * 1000,
          cpu_ms_per_req: cpuUsec / 1000 / Math.max(1, total), mem_mb_after: svcsOf(v).reduce((a, s) => a + after[s].mem, 0) / 1048576, mem_peak_mb: svcsOf(v).reduce((a, s) => a + (after[s].peak || 0), 0) / 1048576, loadgenCpuPct,
        });
        console.log(`${ep} ${v} c=${c} run${run_ + 1}: ${round(samples.at(-1).rps, 0)} rps p50 ${round(samples.at(-1).p50_ms, 1)} p99 ${round(samples.at(-1).p99_ms, 1)} ms cpu ${round(samples.at(-1).cpu_ms_per_req, 2)} ms/req non200=${samples.at(-1).non200} lg=${loadgenCpuPct}%`);
      }
      const med = (k) => median(samples.map((s) => s[k]));
      const rng = (k) => [round(Math.min(...samples.map((s) => s[k])), 2), round(Math.max(...samples.map((s) => s[k])), 2)];
      results.runs.push({ endpoint: ep, variant: v, concurrency: c, runs: samples.length, median: Object.fromEntries(['rps', 'p50_ms', 'p95_ms', 'p99_ms', 'avg_ms', 'cpu_ms_per_req', 'mem_mb_after', 'mem_peak_mb', 'loadgenCpuPct'].map((k) => [k, round(med(k), 2)])), range: Object.fromEntries(['rps', 'p50_ms', 'p99_ms', 'cpu_ms_per_req'].map((k) => [k, rng(k)])), non200: samples.reduce((a, s) => a + s.non200, 0), samples });
    }
  }
}
// load-generator ceiling: static file and trivial PHP script on classic, same concurrency as the heavy runs
dc(['up', '-d', '--force-recreate', '--no-deps', 'classic'], { env: { ...process.env, LAB_THREADS: T } });
await waitFor('classic');
for (const [name, path] of [['static_file', '/readme.html'], ['trivial_php', '/lab-probe.php']]) {
  const { json, loadgenCpuPct } = await ohaWithLoadgenCpu('classic', path, 32, SECS);
  results.ceiling[name] = { rps: round(json.summary.requestsPerSec, 0), p99_ms: round(json.latencyPercentiles.p99 * 1000, 2), loadgenCpuPct };
  console.log(`ceiling ${name}: ${results.ceiling[name].rps} rps (loadgen cpu ${loadgenCpuPct}%)`);
}
fs.writeFileSync(`${ROOT}/results/${TAG}.json`, JSON.stringify(results, null, 2));
console.log('wrote results/' + TAG + '.json');
