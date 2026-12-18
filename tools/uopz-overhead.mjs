#!/usr/bin/env node
// Records the cost of having the (light) uopz extension loaded: the same front page served by classic FrankenPHP
// with and without it, alternating blocks to cancel drift. Output: results/uopz-overhead.json
import fs from 'node:fs';
import { run, sleep, ROOT } from './lib/sh.mjs';
import { request } from './lib/http.mjs';
import { median } from './lib/stats.mjs';
const BLOCKS = 6, PER = 100, WARM = 60, PATHS = ['/', '/seed-post-3/'];
run('docker', ['rm', '-f', 'uopzclassic']);
const up = run('docker', ['run', '-d', '--name', 'uopzclassic', '--network', 'wpw_default', '--cpus', '3', '-e', 'WP_DB_HOST=db', '-e', 'WP_DB_NAME=wp_classic', '-p', '8098:80', 'wpw-frankenphp-worker', 'frankenphp', 'run', '--config', '/etc/frankenphp/Caddyfile.classic', '--adapter', 'caddyfile']);
if (up.code) throw new Error(up.stderr);
await sleep(5000);
const out = { when: new Date().toISOString(), note: 'classic FrankenPHP route, 3 CPUs each; "uopz" container = worker image (light uopz loaded) run with the classic Caddyfile', paths: {} };
try {
  for (const path of PATHS) {
    for (let i = 0; i < WARM; i++) { await request(8081, { path }); await request(8098, { path }); }
    const res = { without: [], with: [] };
    for (let b = 0; b < BLOCKS; b++) for (const [k, port] of b % 2 ? [['with', 8098], ['without', 8081]] : [['without', 8081], ['with', 8098]]) {
      const t = process.hrtime.bigint();
      for (let i = 0; i < PER; i++) await request(port, { path });
      res[k].push(Number(process.hrtime.bigint() - t) / 1e6 / PER);
    }
    const mw = median(res.without), mu = median(res.with);
    out.paths[path] = { without_ms_per_req: res.without.map((x) => +x.toFixed(2)), with_ms_per_req: res.with.map((x) => +x.toFixed(2)), median_without: +mw.toFixed(2), median_with: +mu.toFixed(2), overhead_pct: +(((mu / mw) - 1) * 100).toFixed(1) };
    console.log(path, JSON.stringify(out.paths[path]));
  }
} finally { run('docker', ['rm', '-f', 'uopzclassic']); }
fs.writeFileSync(`${ROOT}/results/uopz-overhead.json`, JSON.stringify(out, null, 2));
