import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const COMPOSE = ['compose', '-f', path.join(ROOT, 'docker', 'compose.yml')];

/** Run a command, return {code, stdout, stderr}. */
export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, cwd: ROOT, ...opts });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** Run and stream to the terminal; throws on non-zero. */
export function runInherit(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited ${r.status}`);
}

export const dc = (args, opts) => run('docker', [...COMPOSE, ...args], opts);
export const dcInherit = (args, opts) => runInherit('docker', [...COMPOSE, ...args], opts);

export function dcSpawn(args, opts = {}) {
  return spawn('docker', [...COMPOSE, ...args], { cwd: ROOT, ...opts });
}

/** wp-cli in the tools container against the classic schema (or WP_DB_NAME override). */
export function wp(args, { db = 'wp_classic', input } = {}) {
  return dc(['run', '--rm', '-T', '--no-deps', '-e', `WP_DB_NAME=${db}`, 'cli', ...args], { input });
}

export function mysql(sql, { db = '', root = true } = {}) {
  const r = dc(['exec', '-T', 'db', 'mariadb', '-uroot', '-proot', ...(db ? [db] : []), '-N', '-B', '-e', sql]);
  return r;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
