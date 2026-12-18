// Shared request cases + normalisation for the differential / isolation tests.
import { request, cookiesFrom } from './http.mjs';

export const USERS = {
  admin: { login: 'admin', pass: 'admin-pass', name: 'Admin User' },
  sub1: { login: 'sub1', pass: 'pass-sub1', name: 'Subscriber 1' },
  sub2: { login: 'sub2', pass: 'pass-sub2', name: 'Subscriber 2' },
  author1: { login: 'author1', pass: 'pass-author1', name: 'Author One' },
  customer1: { login: 'customer1', pass: 'pass-customer1', name: 'Carla Customer' },
  customer2: { login: 'customer2', pass: 'pass-customer2', name: 'Dmitri Customer' },
};

/** Log in to a variant; returns { cookies, restNonce }. */
export async function login(variant, who) {
  const u = USERS[who];
  const body = new URLSearchParams({ log: u.login, pwd: u.pass, 'wp-submit': 'Log In', redirect_to: 'http://wp.test/wp-admin/', testcookie: '1' }).toString();
  const r = await request(variant, { method: 'POST', path: '/wp-login.php', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, cookies: { wordpress_test_cookie: 'WP Cookie check' } });
  const cookies = cookiesFrom(r);
  if (r.status !== 302 || !Object.keys(cookies).some((k) => k.startsWith('wordpress_logged_in_'))) throw new Error(`login failed for ${who} on ${variant}: ${r.status}`);
  const n = await request(variant, { path: '/wp-admin/admin-ajax.php?action=rest-nonce', cookies });
  return { cookies, restNonce: n.body.toString().trim() };
}

export const FRONT = [
  '/', '/seed-post-3/', '/seed-post-17/', '/?s=needle-7', '/?s=zzzz-no-results', '/category/alpha/', '/category/beta/', '/tag/red/', '/author/author1/', '/2024/01/', '/2024/02/', '/page/2/', '/page/3/',
  '/about/', '/contact/', '/nope/', '/?p=3', '/?page_id=0', '/seed-post-1/comment-page-1/', '/feed/', '/comments/feed/', '/?feed=bogus', '/robots.txt', '/wp-sitemap.xml',
  '/wp-sitemap-posts-post-1.xml', '/private-note/', '/secret-draft/', '/?author=2', '/seed-post-3', '/?cat=1', '/category/alpha/page/2/', '/?m=202401', '/?s=', '/index.php?p=5',
];
export const REST = [
  '/wp-json/', '/wp-json/wp/v2/posts', '/wp-json/wp/v2/posts?per_page=2&page=2', '/wp-json/wp/v2/posts/5', '/wp-json/wp/v2/pages', '/wp-json/wp/v2/categories', '/wp-json/wp/v2/tags',
  '/wp-json/wp/v2/users', '/wp-json/wp/v2/types', '/wp-json/wp/v2/search?search=needle', '/wp-json/wp/v2/posts/9999', '/wp-json/nope/v1/x', '/?rest_route=/wp/v2/pages', '/wp-json/wp/v2/comments?post=1',
  '/wp-json/wp/v2/settings', '/wp-json/wp/v2/users/me', '/wp-json/oembed/1.0/embed?url=http%3A%2F%2Fwp.test%2Fseed-post-3%2F',
];

/** The request script. Each step: { id, as?, method, path, body?, headers?, nonce? } */
export function buildSteps() {
  const steps = [];
  const add = (id, o) => steps.push({ id, ...o });
  for (const p of FRONT) add(`front ${p}`, { path: p });
  for (const p of REST) add(`rest ${p}`, { path: p });
  add('head /', { method: 'HEAD', path: '/' });
  add('head post', { method: 'HEAD', path: '/seed-post-3/' });
  add('post /', { method: 'POST', path: '/', body: 'a=1&b[]=2', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  add('post rest comment (anon)', { method: 'POST', path: '/wp-json/wp/v2/comments', body: JSON.stringify({ post: 4, author_name: 'Anon', author_email: 'anon@wp.test', content: 'Hello from the differential test' }), headers: { 'Content-Type': 'application/json' } });
  add('post rest invalid json', { method: 'POST', path: '/wp-json/wp/v2/posts', body: '{bad', headers: { 'Content-Type': 'application/json' } });
  add('post comment form (classic route in worker)', { method: 'POST', path: '/wp-comments-post.php', body: 'comment_post_ID=2&author=Form&email=form%40wp.test&comment=Form+comment&comment_parent=0', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  add('wp-login.php (classic route)', { path: '/wp-login.php' });
  add('wp-login.php?action=lostpassword', { path: '/wp-login.php?action=lostpassword' });
  add('wp-login.php redirect anon wp-admin', { path: '/wp-admin/' });
  // authenticated
  for (const who of ['admin', 'sub1', 'author1']) {
    for (const p of ['/', '/seed-post-3/', '/private-note/', '/secret-draft/', '/?s=needle-7', '/nope/', '/wp-json/wp/v2/users/me', '/wp-json/wp/v2/posts?status=draft', '/wp-json/wp/v2/settings']) {
      add(`as ${who} ${p}`, { as: who, path: p, nonce: p.startsWith('/wp-json') });
    }
  }
  add('as admin /wp-admin/ (classic route)', { as: 'admin', path: '/wp-admin/' });
  add('as admin /wp-admin/edit.php (classic route)', { as: 'admin', path: '/wp-admin/edit.php' });
  add('as sub1 /wp-admin/profile.php (classic route)', { as: 'sub1', path: '/wp-admin/profile.php' });
  add('as admin rest create draft', { as: 'admin', method: 'POST', path: '/wp-json/wp/v2/posts', nonce: true, body: JSON.stringify({ title: 'Diff draft', status: 'draft', content: 'x' }), headers: { 'Content-Type': 'application/json' } });
  return steps;
}

// ---- normalisation ----------------------------------------------------------------------------
export const RULES = [
  ['ver= cache buster', /([?&;](?:ver|v)=)[^&"'\s<>)]+/g, '$1X'],
  ['nonce (attr/value)', /(nonce[^0-9a-f\n]{0,40})[0-9a-f]{10}\b/gi, '$1NONCE'],
  ['_wpnonce=', /(_wpnonce=)[0-9a-f]{10}/g, '$1NONCE'],
  // only dates in the current year: rows created during the run get wall-clock dates; seeded content (2024) is compared exactly
  ['json date fields of rows created during the run', new RegExp('("(?:date|date_gmt|modified|modified_gmt)":")' + new Date().getUTCFullYear() + '-\\d\\d-\\d\\dT[\\d:]+', 'g'), '$1TS'],
  ['json id of created rows', /("id":)\d+(,"post":4,"parent")/g, '$1ID$2'],
  ['comment id link', /(comment-)\d+/g, '$1N'],
  ['rest nonce in settings blob', /("nonce":")[0-9a-f]{10}/g, '$1NONCE'],
  ['unfiltered_html hidden nonce', /(_wp_unfiltered_html_comment[^>]*value=\\?")[0-9a-f]{10}/g, '$1NONCE'],
  ['oembed data-secret (random)', /(data-secret=\\*")[A-Za-z0-9]{10}/g, '$1SECRET'],
  ['userSettings unix time', /(\\?"time\\?":\\?")\d{10}/g, '$1T'],
  ['hidden *nonce* input value', /((?:id|name)=\\?"_?[a-z_-]*nonce[a-z_-]*\\?"[^>]{0,80}?value=\\?")[0-9a-f]{10}/gi, '$1NONCE'],
  ['oembed secret= (random)', /(secret=)[A-Za-z0-9]{10}/g, '$1SECRET'],
  ['admin time-of-day inputs', /(id=\\?"(?:ss|mn|hh|jj|aa|mm)\\?"[^>]{0,60}?value=\\?")\d+/g, '$1T'],
  ['SiteHealth json nonces', /("site_status(?:_result)?\\?":\\?")[0-9a-f]{10}/g, '$1NONCE'],
  ['_inline_edit nonce', /(id=\\?"_inline_edit\\?"[^>]{0,60}?value=\\?")[0-9a-f]{10}/g, '$1NONCE'],
  ['generated password hint (data-pw)', /(data-pw=\\?")[^"]+/g, '$1PW'],
  ['time datetime attr of rows created during the run', new RegExp('(<time datetime=\\\\?")' + new Date().getUTCFullYear() + '-[\\d\\-T:+]+', 'g'), '$1TS'],
  ['quick-edit minute input (wall clock)', /(name=\\?"(?:mn|ss|hh)\\?" value=\\?")\d+/g, '$1T'],
  ['"Last Modified ... at hh:mm" cell (wall clock)', /(Last Modified<br \/>[^<]*? at )\d{1,2}:\d{2}( [ap]m)/g, '$1T$2'],
  ['hh/mn/ss divs of rows created during the run', /(<div class=\\?"(?:hh|mn|ss)\\?">)\d+/g, '$1T'],
  ['session token / auth check', /(wp-auth-check[^>]*data-[a-z-]+=")[^"]*/g, '$1X'],
];

/** Delegated (classic-route) steps are not what is under test; they get an extra-loose pass: any bare 10-hex token. */
export const LOOSE = ['loose: any 10-hex token', /\b[0-9a-f]{10}\b/g, 'HEX10'];
/** Rules that could hide stale or cross-user data (ids, dates, tokens). --strict drops them for worker-served steps. */
export const BROAD = new Set(['comment id link', 'json date fields', 'json id of created rows', 'ver= cache buster']);
export function normalize(buf, hits, loose = false, strict = false) {
  let s = buf.toString('utf8');
  if (loose) s = s.replace(LOOSE[1], () => { hits[LOOSE[0]] = (hits[LOOSE[0]] ?? 0) + 1; return LOOSE[2]; });
  for (const [name, re, rep] of RULES) {
    if (strict && !loose && BROAD.has(name)) continue;
    s = s.replace(re, (...a) => { hits[name] = (hits[name] ?? 0) + 1; return rep.replace(/\$(\d)/g, (_, i) => a[Number(i)] ?? ''); });
  }
  return s;
}

const HEADER_ALLOW = ['content-type', 'location', 'cache-control', 'x-redirect-by', 'link', 'x-robots-tag', 'expires', 'x-pingback', 'last-modified', 'content-disposition', 'x-content-type-options', 'allow', 'access-control-allow-headers', 'access-control-expose-headers', 'x-wp-total', 'x-wp-totalpages', 'referrer-policy', 'x-frame-options', 'content-length'];
export function normHeaders(h, hits) {
  const o = {};
  for (const k of HEADER_ALLOW) if (h[k] !== undefined) o[k] = String(h[k]).replace(/([?&;]ver=)[^&"']+/g, '$1X').replace(/_wpnonce=[0-9a-f]{10}/g, '_wpnonce=NONCE');
  const sc = h['set-cookie'];
  if (sc) o['set-cookie-names'] = sc.map((c) => c.split('=')[0]).sort().join(',');
  delete o['content-length']; // body is compared separately; length differs only through normalised bytes
  return o;
}

/** Execute the steps against one variant (fresh login per user). */
export const isDelegated = (id) => /classic route|wp-login|wp-admin|wp-comments-post/.test(id);
export async function runSteps(variant, steps, sessions, { onStep } = {}) {
  const out = [];
  for (const st of steps) {
    const sess = st.as ? sessions[st.as] : null;
    const headers = { 'User-Agent': 'diff-test/1.0', ...(st.headers ?? {}) };
    if (st.nonce && sess) headers['X-WP-Nonce'] = sess.restNonce;
    const r = await request(variant, { method: st.method ?? 'GET', path: st.path, body: st.body, headers, cookies: sess?.cookies });
    out.push({ id: st.id, status: r.status, headers: r.headers, body: r.body, ms: r.ms });
    onStep?.(st, r);
  }
  return out;
}
