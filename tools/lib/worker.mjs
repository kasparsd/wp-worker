import { dc, dcInherit, sleep, run } from './sh.mjs';
import { waitFor, request } from './http.mjs';

/** (Re)create the worker service with env overrides, wait until it answers. */
export async function restartWorker(env = {}) {
  const args = ['run', '--rm']; // placeholder, not used
  const e = { ...process.env, ...env };
  const r = run('docker', ['compose', '-f', 'docker/compose.yml', 'up', '-d', '--force-recreate', '--no-deps', 'worker'], { env: e });
  if (r.code) throw new Error('worker up failed: ' + r.stderr);
  // wait for a 200 on the front page
  for (let i = 0; i < 90; i++) {
    try { const x = await request('worker', { path: '/' }); if (x.status === 200) return; } catch {}
    await sleep(1000);
  }
  throw new Error('worker not ready');
}

export function workerLogs(tail = 60) {
  return dc(['logs', '--no-log-prefix', '--tail=' + tail, 'worker']).stdout + dc(['logs', '--no-log-prefix', '--tail=' + tail, 'worker']).stderr;
}

export function readCensus() {
  const r = dc(['exec', '-T', 'worker', 'sh', '-c', 'cat /tmp/wp-worker-census.jsonl 2>/dev/null || true']);
  return r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
