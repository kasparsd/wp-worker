#!/usr/bin/env node
// Which hooks does classic FrankenPHP have at template_redirect that the worker lacks? (And the reverse.)
// A missing hook means a plugin registered it at `init` conditionally on the user or request, and the worker ran `init` once at boot as an
// anonymous visitor. Each hit is a candidate for a profile (worker/profiles/<plugin>.php). Core alone must report zero.
// Usage: node tools/hook-diff.mjs [--tag=hooks]      (stack up; add LAB_DB_SUFFIX=_woo for the store)
import fs from 'node:fs';
import { request } from './lib/http.mjs';
import { login } from './lib/cases.mjs';
import { ROOT } from './lib/sh.mjs';
const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.split('=')[1] : d; };
const TAG = arg('tag', 'hook-diff');
const woo = process.env.LAB_DB_SUFFIX === '_woo';
const IDS = ['anonymous', 'sub1', 'admin', ...(woo ? ['customer1'] : [])];
const URLS = ['/', '/seed-post-3/', ...(woo ? ['/shop/', '/cart/', '/product/lab-product-03/', '/my-account/'] : [])];
const dump = async (variant, path, sess) => {
  const r = await request(variant, { path: path + (path.includes('?') ? '&' : '?') + '__lab_hooks=1', cookies: sess?.cookies });
  if (r.status !== 200) throw new Error(`${variant} ${path}: ${r.status}`);
  return new Set(JSON.parse(r.body.toString()));
};
const rows = [];
for (const who of IDS) {
  const sess = {}; if (who !== 'anonymous') for (const v of ['classic', 'worker']) sess[v] = await login(v, who);
  for (const path of URLS) {
    const c = await dump('classic', path, sess.classic), w = await dump('worker', path, sess.worker);
    for (const w2 of [await dump('worker', path, sess.worker)]) for (const x of w2) w.add(x); // second hit: any thread
    const missing = [...c].filter((x) => !w.has(x)), extra = [...w].filter((x) => !c.has(x));
    rows.push({ who, path, classicHooks: c.size, workerHooks: w.size, missingInWorker: missing, extraInWorker: extra });
  }
}
const uniq = (k) => [...new Set(rows.flatMap((r) => r[k]))];
const out = { when: new Date().toISOString(), store: woo, identities: IDS, urls: URLS, missingInWorker: uniq('missingInWorker'), extraInWorker: uniq('extraInWorker'), rows };
fs.writeFileSync(`${ROOT}/results/${TAG}.json`, JSON.stringify(out, null, 2));
console.log(`${rows.length} identity×URL combinations; hooks missing in worker: ${out.missingInWorker.length}; extra in worker: ${out.extraInWorker.length}`);
for (const x of out.missingInWorker.slice(0, 40)) console.log('  MISSING', x);
for (const x of out.extraInWorker.slice(0, 20)) console.log('  EXTRA  ', x);
process.exit(out.missingInWorker.length || out.extraInWorker.length ? 1 : 0);
