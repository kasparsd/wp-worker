#!/usr/bin/env node
// Isolation gate. Interleaves anonymous / subscriber / author / admin traffic against the worker and asserts that no
// response carries another identity, another user's nonce, private content, or different enqueued assets than classic.
// Usage: node tools/isolation.mjs [--n=600] [--seed=3] [--workers=1] [--conc=16]
import fs from 'node:fs';
import { request } from './lib/http.mjs';
import { login, USERS, normalize, normHeaders } from './lib/cases.mjs';
import { restartWorker } from './lib/worker.mjs';
import { ROOT, run } from './lib/sh.mjs';
import { waitFor } from './lib/http.mjs';

const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.split('=')[1] : d; };
const N = Number(arg('n', 600)), SEED = Number(arg('seed', 3)), W = arg('workers', '1'), CONC = Number(arg('conc', 16));
const rng = ((s) => () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32))(SEED);
const pick = (a) => a[Math.floor(rng() * a.length)];

run('node', ['tools/lab.mjs', 'reset']);
run('docker', ['compose', '-f', 'docker/compose.yml', 'restart', 'classic'], { cwd: ROOT });
const LAYERS = arg('layers', 'all');
await restartWorker({ WP_WORKER_LAYERS: LAYERS, LAB_WORKERS_FRONT: W, LAB_WORKERS_REST: W });
await waitFor('classic');

const WHO = ['anon', 'sub1', 'sub2', 'author1', 'admin'];
const sess = { classic: {}, worker: {} };
for (const v of ['classic', 'worker']) for (const who of WHO.slice(1)) sess[v][who] = await login(v, who);
const FRONT = ['/', '/seed-post-3/', '/private-note/', '/secret-draft/', '/?s=needle-7', '/nope/', '/category/alpha/', '/about/'];
const REST = ['/wp-json/wp/v2/users/me', '/wp-json/wp/v2/posts?status=draft,private,publish&per_page=3', '/wp-json/wp/v2/settings', '/wp-json/wp/v2/users?context=edit'];
const DIE = ['/?feed=bogus', '/wp-sitemap.xml', '/seed-post-3', '/?author=2'];
const SECRETS = ['PRIVATE-SECRET-TOKEN', 'DRAFT-SECRET-TOKEN'];

const failures = [];
const fail = (who, path, what, extra = {}) => failures.push({ who, path, what, ...extra });
const ids = (html) => [...html.matchAll(/<(?:script|link|style)[^>]*\sid=["']([^"']+)["']/g)].map((m) => m[1]).sort();

async function fire(v, who, path, { nonceOf } = {}) {
  const s = who === 'anon' ? null : sess[v][who];
  const headers = { 'User-Agent': 'isolation/1.0' };
  if (path.startsWith('/wp-json')) headers['X-WP-Nonce'] = nonceOf ? sess[v][nonceOf].restNonce : s?.restNonce ?? '';
  return request(v, { path, headers, cookies: s?.cookies });
}

function assertIdentity(who, path, r, nonceOf) {
  const body = r.body.toString();
  const owner = nonceOf ?? who; // whose nonce was presented
  if (path.startsWith('/wp-json/wp/v2/users/me')) {
    if (who === 'anon' || (nonceOf && nonceOf !== who)) {
      // cookie auth without a valid nonce is treated as anonymous (401/403) -- never as someone else
      if (r.status === 200) fail(who, path, 'REST users/me returned 200 without valid cookie+nonce', { body: body.slice(0, 120) });
    } else {
      const j = JSON.parse(body);
      if (j.name !== USERS[who].name) fail(who, path, `REST users/me returned wrong identity: ${j.name}`);
    }
    return;
  }
  if (path.startsWith('/wp-json')) {
    if (who === 'anon') for (const t of SECRETS) if (body.includes(t)) fail(who, path, 'anon REST saw secret');
    if (['sub1', 'sub2', 'author1'].includes(who)) for (const t of SECRETS) if (body.includes(t)) fail(who, path, 'non-admin REST saw secret');
    return;
  }
  if (!path.startsWith('/')) return;
  if (r.status >= 500) return fail(who, path, `status ${r.status}`);
  const isHtml = /text\/html/.test(String(r.headers['content-type']));
  if (!isHtml) return;
  const cls = /<body[^>]*class="([^"]*)"/.exec(body)?.[1] ?? '';
  const nameMatch = /wp-admin-bar-my-account[\s\S]{0,300}?display-name[^>]*>([^<]*)</.exec(body)?.[1];
  if (who === 'anon') {
    if (/logged-in|admin-bar/.test(cls) || nameMatch) fail(who, path, 'anonymous response carries a logged-in identity', { cls, nameMatch });
    if ((r.headers['set-cookie'] ?? []).some((c) => /logged_in/.test(c))) fail(who, path, 'anonymous response sets an auth cookie');
  } else if (/\/(wp-sitemap|\?feed|\?author)/.test(path) === false && r.status === 200) {
    if (nameMatch !== USERS[who].name) fail(who, path, `expected admin-bar identity "${USERS[who].name}", got "${nameMatch}"`);
  }
  for (const t of SECRETS) if (body.includes(t) && who !== 'admin') fail(who, path, 'non-admin response contains private/draft content');
}

// ---- A: sequential interleaving, differential vs classic + identity asserts --------------------
const seq = [];
for (let i = 0; i < N; i++) {
  const who = pick(WHO);
  const kind = rng();
  if (kind < 0.55) seq.push({ who, path: pick(FRONT) });
  else if (kind < 0.8) seq.push({ who, path: pick(REST) });
  else if (kind < 0.9) seq.push({ who, path: pick(DIE) });
  else seq.push({ who, path: '/wp-json/wp/v2/users/me', nonceOf: pick(WHO.slice(1)) }); // cross-user nonce misuse
}
const hits = {};
let diffs = 0, compared = 0;
for (const st of seq) {
  const a = await fire('classic', st.who, st.path, st);
  const b = await fire('worker', st.who, st.path, st);
  compared++;
  assertIdentity(st.who, st.path, b, st.nonceOf);
  const na = normalize(a.body, hits), nb = normalize(b.body, hits);
  const sameAssets = JSON.stringify(ids(na)) === JSON.stringify(ids(nb));
  if (a.status !== b.status || na !== nb || JSON.stringify(normHeaders(a.headers)) !== JSON.stringify(normHeaders(b.headers))) {
    diffs++;
    fail(st.who, st.path, 'response differs from classic', { classic: a.status, worker: b.status, sameAssets, classicLen: na.length, workerLen: nb.length });
  }
}
console.log(`A interleaved (${WHO.length} identities, ${compared} requests): ${diffs} differ from classic`);

// ---- B: after wp_die / exit / redirect the next request must be clean -------------------------
let bChecks = 0;
for (let i = 0; i < 40; i++) {
  const bad = pick(DIE), next = pick(FRONT), who = pick(WHO), who2 = pick(WHO);
  await fire('worker', who, bad);
  const r = await fire('worker', who2, next);
  const c = await fire('classic', who2, next);
  bChecks++;
  assertIdentity(who2, next, r);
  if (normalize(r.body, {}) !== normalize(c.body, {}) || r.status !== c.status) fail(who2, next, `request after ${bad} (as ${who}) is not clean`);
}
console.log(`B after wp_die/exit/redirect: ${bChecks} follow-up requests checked`);

// ---- C: concurrent identity soak (no classic comparison, identity assertions only) ---------------
let cDone = 0;
const jobs = Array.from({ length: Number(arg('cn', 1500)) }, () => ({ who: pick(WHO), path: rng() < 0.7 ? pick(FRONT) : pick(REST) }));
let idx = 0;
await Promise.all(Array.from({ length: CONC }, async () => {
  while (idx < jobs.length) {
    const st = jobs[idx++];
    const r = await fire('worker', st.who, st.path);
    assertIdentity(st.who, st.path, r);
    cDone++;
  }
}));
console.log(`C concurrent (conc=${CONC}): ${cDone} requests checked`);

const out = { when: new Date().toISOString(), layers: LAYERS, workersPerPool: W, seed: SEED, sequential: compared, afterDie: bChecks, concurrent: cDone, failures: failures.length, failureSamples: failures.slice(0, 25) };
fs.writeFileSync(`${ROOT}/results/gate2-isolation${LAYERS === 'all' ? '' : '-' + LAYERS.replace(/,/g, '+')}.json`, JSON.stringify(out, null, 2));
console.log(failures.length ? `FAIL: ${failures.length} isolation failures` : 'PASS: no cross-request identity, nonce, content or asset leak observed');
for (const f of failures.slice(0, 10)) console.log(' ', JSON.stringify(f));
process.exit(failures.length ? 1 : 0);
