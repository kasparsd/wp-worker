#!/usr/bin/env node
// WooCommerce store test. Needs the stack on the *_woo schemas:  LAB_DB_SUFFIX=_woo node tools/lab.mjs up   (after `lab.mjs init-woo`)
//
// Five shoppers (2 anonymous, 2 customers, 1 admin), each with a cookie jar and a MODEL of what their cart must contain.
//  A  differential: the same seeded random shopping script runs against classic FrankenPHP and the worker (each on its own
//     freshly restored schema); every response must match after normalisation.
//  B  oracle (worker only, sequential): after every step, the shopper's Store API cart must equal the model, so a cart
//     leaking between shoppers fails even if classic and worker would agree.
//  C  oracle under concurrency: the 5 shoppers act in parallel on a multi-thread worker.
//  D  orders: every placed order shows up for its customer and for nobody else.
// Usage: node tools/woo.mjs [--n=250] [--seed=1] [--workers=4] [--conc-n=120]
import fs from 'node:fs';
import { request } from './lib/http.mjs';
import { login, normalize, USERS } from './lib/cases.mjs';
import { restartWorker } from './lib/worker.mjs';
import { dc, ROOT, sleep } from './lib/sh.mjs';

process.env.LAB_DB_SUFFIX = '_woo';
const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.split('=')[1] : d; };
const N = Number(arg('n', 250)), SEED = Number(arg('seed', 1)), W = arg('workers', '4'), CN = Number(arg('conc-n', 120));

// ---- seeded rng + catalogue (prices from tools/php/seed-woo.php)
let s = SEED >>> 0;
const rng = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
const pick = (a) => a[Math.floor(rng() * a.length)];
const PRODUCT_IDS = Array.from({ length: 24 }, (_, i) => 44 + i); // product i+1 => id 44+i
const price = (id) => { const i = id - 43; return (i % 5 === 0 ? 8 + i : 10 + i) * 100; };
const VIEWS = ['/shop/', '/product/lab-product-03/', '/product/lab-product-10/', '/product/lab-shirt/', '/product-category/clothing/', '/product-category/music/', '/cart/', '/checkout/', '/?s=widget&post_type=product', '/shop/?orderby=price', '/wp-json/wc/store/v1/products', '/wp-json/wc/store/v1/products?per_page=5&page=2', '/wp-json/wc/store/v1/products/46', '/my-account/', '/?add-to-cart=999999', '/product/lab-product-24/'];

const driftRetries = { n: 0 };
// ---- shoppers
const IDENT = [['anon1', null], ['anon2', null], ['customer1', 'customer1'], ['customer2', 'customer2'], ['admin', 'admin']];
class Shopper {
  constructor(variant, name, user) { this.variant = variant; this.name = name; this.user = user; this.jar = {}; this.nonce = ''; this.cart = new Map(); this.coupon = false; this.orders = []; this.restNonce = ''; }
  async init() {
    if (this.user) { const l = await login(this.variant, this.user); Object.assign(this.jar, l.cookies); this.restNonce = l.restNonce; }
    // logged-in shoppers have a PERSISTENT cart (user meta): start every phase from an empty one
    await this.api('cart'); await this.req({ api: true, method: 'DELETE', path: '/wp-json/wc/store/v1/cart/items' });
    const c = JSON.parse((await this.api('cart')).body.toString()); for (const cp of c.coupons ?? []) await this.api('cart/remove-coupon', { code: cp.code });
    return this;
  }
  absorb(r) {
    for (const c of r.headers['set-cookie'] ?? []) {
      const [kv, ...attrs] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1);
      const dead = !v || v === 'deleted' || attrs.some((a) => /max-age=0|expires=.*1970/i.test(a));
      if (dead) delete this.jar[k]; else this.jar[k] = v;
    }
    if (r.headers.nonce) this.nonce = r.headers.nonce;
  }
  async req(opt) {
    const headers = { 'User-Agent': 'woo-test/1.0', ...(opt.headers ?? {}) };
    if (opt.api) { headers['Content-Type'] = 'application/json'; if (this.nonce) headers.Nonce = this.nonce; if (this.restNonce) headers['X-WP-Nonce'] = this.restNonce; }
    const go = () => request(this.variant, { method: opt.method ?? 'GET', path: opt.path, headers, body: opt.body === undefined ? undefined : (typeof opt.body === 'string' ? opt.body : JSON.stringify(opt.body)), cookies: this.jar });
    let r = await go();
    // the worker's option-drift guard answers 307 to the same URL and recycles; a browser follows it, so do the same (once) and count it
    for (let k = 0; k < 8 && r.status === 307 && String(r.headers['x-wp-worker'] ?? '').startsWith('recycled-after-drift'); k++) { driftRetries.n++; r = await go(); }
    this.absorb(r);
    return r;
  }
  api = (path, body) => this.req({ api: true, method: body === undefined ? 'GET' : 'POST', path: `/wp-json/wc/store/v1/${path}`, body });
}

// ---- the script: one action list per shopper, generated once from the seed so both variants get identical steps
function makeScript(n) {
  const steps = [];
  for (let i = 0; i < n; i++) {
    const who = pick(IDENT)[0], roll = rng();
    if (roll < 0.30) steps.push({ who, op: 'view', path: pick(VIEWS) });
    else if (roll < 0.55) steps.push({ who, op: 'add', id: pick(PRODUCT_IDS), qty: 1 + Math.floor(rng() * 3) });
    else if (roll < 0.62) steps.push({ who, op: 'legacy-add', id: pick(PRODUCT_IDS), qty: 1 + Math.floor(rng() * 2) });
    else if (roll < 0.72) steps.push({ who, op: 'setqty', pick: rng(), qty: Math.floor(rng() * 4) });
    else if (roll < 0.78) steps.push({ who, op: 'coupon', on: rng() < 0.6 });
    else if (roll < 0.90) steps.push({ who, op: 'cart' });
    else steps.push({ who, op: 'checkout' });
  }
  return steps;
}
const ADDR = (u) => ({ first_name: 'Test', last_name: 'Buyer', address_1: '1 Lab Street', city: 'San Francisco', state: 'CA', postcode: '94103', country: 'US', email: `${u}@wp.test`, phone: '5555550100' });

/** Apply one step; returns { id, r (the response used for comparison), problems[] } and updates the shopper's model. */
async function doStep(sh, st) {
  const out = { id: `${st.who} ${st.op}${st.path ? ' ' + st.path : ''}${st.id ? ' ' + st.id : ''}`, problems: [] };
  switch (st.op) {
    case 'view': out.r = await sh.req({ path: st.path }); break;
    case 'add': {
      if (!sh.nonce) await sh.api('cart');
      out.r = await sh.api('cart/add-item', { id: st.id, quantity: st.qty });
      if (out.r.status === 200 || out.r.status === 201) sh.cart.set(st.id, (sh.cart.get(st.id) ?? 0) + st.qty);
      break;
    }
    case 'legacy-add': {
      out.r = await sh.req({ path: `/?add-to-cart=${st.id}&quantity=${st.qty}` });
      if ([200, 302, 303].includes(out.r.status)) sh.cart.set(st.id, (sh.cart.get(st.id) ?? 0) + st.qty);
      break;
    }
    case 'setqty': {
      const c = await sh.api('cart'); const items = JSON.parse(c.body.toString()).items ?? [];
      if (!items.length) { out.r = c; break; }
      const it = items[Math.floor(st.pick * items.length)];
      out.r = await sh.api('cart/update-item', { key: it.key, quantity: st.qty });
      if (out.r.status === 200) { if (st.qty === 0) sh.cart.delete(it.id); else sh.cart.set(it.id, st.qty); }
      break;
    }
    case 'coupon': {
      if (!sh.nonce) await sh.api('cart');
      out.r = st.on ? await sh.api('cart/apply-coupon', { code: 'save10' }) : await sh.api('cart/remove-coupon', { code: 'save10' });
      if (out.r.status === 200) sh.coupon = st.on;
      break;
    }
    case 'cart': out.r = await sh.api('cart'); break;
    case 'checkout': {
      if (!sh.cart.size) { out.r = await sh.api('cart'); break; }
      await sh.api('cart');
      const a = ADDR(sh.name);
      out.r = await sh.api('checkout', { billing_address: a, shipping_address: a, payment_method: 'cod', payment_data: [], customer_note: '', create_account: false });
      const j = out.r.status === 200 ? JSON.parse(out.r.body.toString()) : null;
      if (j?.order_id) { sh.orders.push(j.order_id); sh.cart.clear(); sh.coupon = false; } else out.problems.push(`checkout failed: ${out.r.status} ${out.r.body.toString().slice(0, 120)}`);
      break;
    }
  }
  return out;
}

/** ORACLE: the shopper's cart (Store API) must equal the model; a logged-in shopper's account page must show their own name. */
async function check(sh) {
  const problems = [];
  const r = await sh.api('cart');
  if (r.status !== 200) return [`${sh.name}: cart GET ${r.status}`];
  const j = JSON.parse(r.body.toString());
  const got = new Map(j.items.map((i) => [i.id, i.quantity]));
  const want = sh.cart;
  const same = got.size === want.size && [...want].every(([k, v]) => got.get(k) === v);
  if (!same) problems.push(`${sh.name}: cart is ${JSON.stringify([...got])} but should be ${JSON.stringify([...want])}`);
  const expItems = [...want].reduce((t, [id, q]) => t + price(id) * q, 0);
  if (String(j.totals.total_items) !== String(expItems)) problems.push(`${sh.name}: total_items ${j.totals.total_items} != ${expItems}`);
  // WooCommerce drops a coupon that is applied to (or left in) an empty cart, so the model only expects one when there are items
  const wantCoupon = sh.coupon && sh.cart.size > 0;
  if (sh.cart.size > 0 && (j.coupons?.length ?? 0) !== (wantCoupon ? 1 : 0)) problems.push(`${sh.name}: coupons ${j.coupons?.length} but expected ${wantCoupon ? 1 : 0}`);
  return problems;
}
async function checkAccount(sh) {
  const r = await sh.req({ path: '/my-account/' }); const b = r.body.toString();
  const problems = [];
  const ownName = sh.user && USERS[sh.user]?.name.split(' ')[0];
  for (const other of ['Carla', 'Dmitri']) {
    const mine = ownName === other;
    if (sh.user?.startsWith('customer')) { if (mine && !b.includes(other)) problems.push(`${sh.name}: own name missing on /my-account/`); if (!mine && b.includes(other)) problems.push(`${sh.name}: sees ${other}'s name on /my-account/`); }
    else if (b.includes(other)) problems.push(`${sh.name}: sees ${other} on /my-account/ without being that customer`);
  }
  return problems;
}

// ---- extra normalisation for WooCommerce output
const WOO_RULES = [
  [/quantity_[0-9a-f]{13}/g, 'quantity_X'],
  [/"date_created(?:_gmt)?":"[^"]+"/g, '"date_created":"T"'],
  [/wc_order_[A-Za-z0-9]{13}/g, 'wc_order_KEY'],
  [/(order[_-]key=)wc_order_\w+/g, '$1KEY'],
  [/"cart_token"[^,}]*/g, '"cart_token":"T"'],
  [/(<time[^>]*datetime=")[^"]+/g, '$1T'],
  [/(Order #\d+ was placed on )[^<]+/g, '$1T'],
  // REST nonces depend on the login session, and classic and worker log in separately; their identity-uniqueness is asserted in check D2
  [/(createNonceMiddleware\( ")[0-9a-f]+/g, '$1N'],
  [/(%22Nonce%22%3A%22)[0-9a-f]+/g, '$1N'], // the Store API nonce preloaded into the cart/checkout block
  [/(%22Nonce-Timestamp%22%3A)\d+/g, '$1T'],
  [/(Cart-Token%22%3A%22)[\w.-]+/g, '$1T'], // JWT of the random guest session id
  [/(wcStoreApiNonceTimestamp: ')\d+/g, '$1T'], // freshness is asserted in D2
];
function norm(r, hits) {
  let b = normalize(r.body, hits, false).toString();
  for (const [re, rep] of WOO_RULES) b = b.replace(re, rep);
  return b;
}

// ---- db reset: every run starts from the pristine store seed
function resetDbs() {
  const dump = fs.readFileSync(`${ROOT}/tmp/seed-woo.sql`);
  for (const db of ['wp_classic_woo', 'wp_worker_woo']) {
    dc(['exec', '-T', 'db', 'mariadb', '-uroot', '-proot', '-e', `DROP DATABASE IF EXISTS ${db}; CREATE DATABASE ${db} CHARACTER SET utf8mb4; GRANT ALL ON ${db}.* TO 'wp'@'%';`]);
    const r = dc(['exec', '-T', 'db', 'mariadb', '-uroot', '-proot', db], { input: dump });
    if (r.code) throw new Error(r.stderr);
  }
}
async function ensureStore() {
  for (const v of ['classic', 'worker']) { const r = await request(v, { path: '/shop/' }); if (r.status !== 200 || !r.body.includes('Lab Product')) throw new Error(`${v} is not serving the store: run  LAB_DB_SUFFIX=_woo node tools/lab.mjs up  after  lab.mjs init-woo`); }
}

const report = { when: new Date().toISOString(), seed: SEED, steps: N, workersPerPool: W, env: { preload: process.env.WP_WORKER_PRELOAD ?? '', constPolicy: process.env.WP_WORKER_CONST_POLICY ?? 'recycle' }, differential: { compared: 0, differing: 0, diffs: [] }, oracle: { checks: 0, problems: [] }, concurrent: { steps: 0, problems: [] }, orders: { placed: 0, problems: [] }, hits: {} };
const script = makeScript(N);

// ---- A + B: sequential, classic vs worker, oracle on both
resetDbs();
await restartWorker({ LAB_WORKERS_FRONT: W, LAB_WORKERS_REST: W, ...(process.env.WP_WORKER_PRELOAD ? { WP_WORKER_PRELOAD: process.env.WP_WORKER_PRELOAD } : {}) });
await ensureStore();
const shoppers = { classic: {}, worker: {} };
for (const v of ['classic', 'worker']) for (const [name, user] of IDENT) shoppers[v][name] = await new Shopper(v, name, user).init();
for (const [i, st] of script.entries()) {
  const a = await doStep(shoppers.classic[st.who], st), b = await doStep(shoppers.worker[st.who], st);
  report.differential.compared++;
  const na = a.r ? norm(a.r, report.hits) : '', nb = b.r ? norm(b.r, report.hits) : '';
  if (a.r && (a.r.status !== b.r.status || na !== nb)) {
    report.differential.differing++;
    let at = 0; while (na[at] === nb[at] && at < na.length) at++;
    report.differential.diffs.push({ i, id: a.id, classic: a.r.status, worker: b.r.status, lenC: na.length, lenW: nb.length, at, c: na.slice(Math.max(0, at - 70), at + 110), w: nb.slice(Math.max(0, at - 70), at + 110) });
  }
  for (const p of [...a.problems.map((x) => 'classic: ' + x), ...b.problems.map((x) => 'worker: ' + x)]) report.oracle.problems.push(`${a.id}: ${p}`);
  if (i % 3 === 0) {
    for (const [v, sh] of [['classic', shoppers.classic[st.who]], ['worker', shoppers.worker[st.who]]]) { report.oracle.checks++; for (const p of await check(sh)) report.oracle.problems.push(`[${v}] after step ${i} (${a.id}): ${p}`); }
  }
}
for (const [v, set] of Object.entries(shoppers)) for (const sh of Object.values(set)) { report.oracle.checks++; for (const p of [...(await check(sh)), ...(await checkAccount(sh))]) report.oracle.problems.push(`[${v}] final: ${p}`); }

// ---- D: orders appear for their customer only (worker)
for (const sh of Object.values(shoppers.worker)) {
  report.orders.placed += sh.orders.length;
  const r = await sh.req({ path: '/my-account/orders/' }); const b = r.body.toString();
  for (const other of Object.values(shoppers.worker)) for (const id of other.orders) {
    const shown = new RegExp(`#${id}\\b`).test(b);
    const should = other === sh;
    if (sh.user?.startsWith('customer') || sh.user === 'admin') { if (should && !shown) report.orders.problems.push(`${sh.name} does not see own order #${id}`); }
    if (!should && shown && sh.user) report.orders.problems.push(`${sh.name} sees order #${id} of ${other.name}`);
  }
}

// ---- D2: a REST nonce is per user. (A worker that serves the nonce baked in at boot gives every user the same one.)
report.nonces = { problems: [] };
{
  const seen = new Map(); let lastBody = '';
  for (const [name, sh] of Object.entries(shoppers.worker)) {
    const get = async () => { const b = lastBody = (await sh.req({ path: '/cart/' })).body.toString(); return /createNonceMiddleware\( "([0-9a-f]+)"/.exec(b)?.[1] + '/' + /%22Nonce%22%3A%22([0-9a-f]+)/.exec(b)?.[1]; };
    const a = await get(), b = await get();
    { const ts = +/wcStoreApiNonceTimestamp: '(\d+)'/.exec(lastBody)?.[1]; if (!ts || Math.abs(Date.now() / 1000 - ts) > 120) report.nonces.problems.push(`${name}: store-api nonce timestamp ${ts} is not from this request`); }
    if (a.includes('undefined')) { report.nonces.problems.push(`${name}: no nonce in /cart/`); continue; }
    if (a !== b) report.nonces.problems.push(`${name}: nonce changed between two requests of the same session`);
    if (sh.user) { if (seen.has(a)) report.nonces.problems.push(`${name} got the same nonce as ${seen.get(a)}`); seen.set(a, name); }
  }
}

// ---- C: concurrency on the worker, oracle only
const cs = {}; for (const [name, user] of IDENT) cs[name] = await new Shopper('worker', name, user).init();
const per = Object.fromEntries(IDENT.map(([n]) => [n, makeScript(CN * 5).filter((x) => x.who === n).slice(0, CN)]));
await Promise.all(Object.entries(per).map(async ([n, steps]) => {
  for (const [i, st] of steps.entries()) {
    const o = await doStep(cs[n], st); report.concurrent.steps++;
    for (const p of o.problems) report.concurrent.problems.push(`${o.id}: ${p}`);
    if (i % 4 === 0) for (const p of await check(cs[n])) report.concurrent.problems.push(`step ${i} (${o.id}): ${p}`);
  }
}));
for (const sh of Object.values(cs)) for (const p of [...(await check(sh)), ...(await checkAccount(sh))]) report.concurrent.problems.push(`final ${p}`);

report.driftRetries = driftRetries.n;
report.pass = !report.differential.differing && !report.oracle.problems.length && !report.concurrent.problems.length && !report.orders.problems.length && !report.nonces.problems.length;
const tag = arg('tag', 'woo');
fs.writeFileSync(`${ROOT}/results/${tag}.json`, JSON.stringify(report, null, 2));
console.log(`A differential classic vs worker: ${report.differential.compared - report.differential.differing}/${report.differential.compared} identical`);
console.log(`B oracle (cart == model): ${report.oracle.checks} checks, ${report.oracle.problems.length} problems`);
console.log(`C concurrent (${W} threads/pool): ${report.concurrent.steps} steps, ${report.concurrent.problems.length} problems`);
console.log(`D2 nonces per user: ${report.nonces.problems.length} problems`);
console.log(`D orders: ${report.orders.placed} placed, ${report.orders.problems.length} problems`);
for (const d of report.differential.diffs.slice(0, 6)) console.log('  DIFF', d.id, d.classic, d.worker, d.lenC, d.lenW, '\n    C:', d.c.replace(/\s+/g, ' '), '\n    W:', d.w.replace(/\s+/g, ' '));
for (const p of [...report.oracle.problems, ...report.concurrent.problems, ...report.orders.problems].slice(0, 8)) console.log('  PROBLEM', p);
console.log(report.pass ? 'PASS' : 'FAIL');
process.exit(report.pass ? 0 : 1);
