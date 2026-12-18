#!/usr/bin/env node
// Leak census: run a request mix against a census-enabled worker, report what each request dirtied
// and what the reset layer failed to put back. Usage: node tools/census.mjs [layers=naked|all|csv] [out=name]
import fs from 'node:fs';
import { request } from './lib/http.mjs';
import { restartWorker, readCensus } from './lib/worker.mjs';
import { ROOT } from './lib/sh.mjs';

const layers = process.argv[2] ?? 'naked';
const name = process.argv[3] ?? `census-${layers.replace(/,/g, '+')}${process.env.LAB_DB_SUFFIX === '_woo' ? '-woo' : ''}`;
await restartWorker({ WP_WORKER_CENSUS: '1', WP_WORKER_LAYERS: layers, LAB_WORKERS_FRONT: '1', LAB_WORKERS_REST: '1' });

const MIX = [
  ['front', '/'], ['front', '/'], ['front', '/seed-post-3/'], ['front', '/seed-post-3/'], ['front', '/?s=needle-7'], ['front', '/category/alpha/'],
  ['front', '/page/2/'], ['front', '/about/'], ['front', '/nope/'], ['front', '/seed-post-3'], ['front', '/'],
  ['rest', '/wp-json/'], ['rest', '/wp-json/wp/v2/posts'], ['rest', '/wp-json/wp/v2/posts/1'], ['rest', '/wp-json/wp/v2/users'], ['rest', '/wp-json/wp/v2/posts'],
];
if (process.env.LAB_DB_SUFFIX === '_woo') MIX.push(['front', '/shop/'], ['front', '/product/lab-product-03/'], ['front', '/product/lab-shirt/'], ['front', '/cart/'], ['front', '/checkout/'], ['front', '/my-account/'], ['front', '/?add-to-cart=46'], ['front', '/shop/'], ['front', '/product-category/music/'], ['rest', '/wp-json/wc/store/v1/products'], ['rest', '/wp-json/wc/store/v1/cart'], ['front', '/cart/']);
const results = [];
for (const [pool, p] of MIX) {
  const r = await request('worker', { path: p, headers: { 'User-Agent': 'census/1.0' } });
  results.push({ pool, path: p, status: r.status, bytes: r.body.length });
}
const rows = readCensus();
const out = { layers, requests: results, census: rows };
fs.writeFileSync(`${ROOT}/results/${name}.json`, JSON.stringify(out, null, 2));

const union = new Map();
for (const row of rows) for (const k of row.residual) union.set(k, (union.get(k) ?? 0) + 1);
console.log(`layers=${layers}: ${rows.length} requests recorded; ${union.size} distinct residual (not reset) items`);
for (const [k, c] of [...union].sort((a, b) => b[1] - a[1])) console.log(String(c).padStart(3), k);
const nf=new Set();rows.forEach(r=>(r.new_files||[]).forEach(f=>nf.add(f)));console.log('\nfiles loaded lazily after boot ('+nf.size+'):',[...nf].join(' '));
console.log('\nper request: bytes, #dirty-before-reset, #residual');
rows.forEach((r, i) => console.log(`  ${String(i + 1).padStart(2)} ${results[i]?.path.padEnd(26)} ${results[i]?.status} ${String(results[i]?.bytes).padStart(7)}  dirty=${r.dirty.length} residual=${r.residual.length} end=${r.end ?? ''} ${r.ms}ms`));
