import http from 'node:http';

export const VARIANTS = {
  classic: { port: 8081 },
  worker: { port: 8082 },
  fpm: { port: 8083 },
};
export const HOST = 'wp.test';
const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });

/**
 * One HTTP request to a variant, always with Host: wp.test (WP_HOME is fixed).
 * Returns { status, headers, body (Buffer), ms }.
 */
export function request(variant, { method = 'GET', path = '/', headers = {}, body, cookies } = {}) {
  const port = typeof variant === 'number' ? variant : VARIANTS[variant].port;
  return new Promise((resolve, reject) => {
    const h = { Host: HOST, ...headers };
    if (cookies) h.Cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    if (body !== undefined && !h['Content-Length']) h['Content-Length'] = Buffer.byteLength(body);
    const t0 = process.hrtime.bigint();
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: h, agent }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          rawHeaders: res.rawHeaders,
          body: Buffer.concat(chunks),
          ms: Number(process.hrtime.bigint() - t0) / 1e6,
        }),
      );
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('timeout')));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** Parse Set-Cookie headers into {name: value}. */
export function cookiesFrom(res) {
  const out = {};
  for (const c of res.headers['set-cookie'] ?? []) {
    const [kv] = c.split(';');
    const i = kv.indexOf('=');
    const v = kv.slice(i + 1);
    if (v && v !== 'deleted') out[kv.slice(0, i)] = v;
  }
  return out;
}

export async function waitFor(variant, { path = '/lab-probe.php', tries = 60 } = {}) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await request(variant, { path });
      if (r.status < 500) return r;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${variant} did not become ready`);
}
