#!/usr/bin/env node
// Lab entrypoint: `node tools/lab.mjs <command>`
import fs from 'node:fs';
import path from 'node:path';
import { dc, dcInherit, wp, mysql, sleep, ROOT } from './lib/sh.mjs';
import { request, waitFor } from './lib/http.mjs';

const VARIANT_DBS = ['wp_classic', 'wp_worker', 'wp_fpm'];
const cmds = {
  async build() { dcInherit(['build']); },
  async up(args) { dcInherit(['up', '-d', ...(args.length ? args : ['db', 'classic', 'worker', 'fpm', 'nginx'])]); },
  async down() { dcInherit(['down']); },
  async 'down-v'() { dcInherit(['down', '-v']); },
  async logs(args) { dcInherit(['logs', '--no-log-prefix', '--tail=80', ...args]); },

  /** Create schemas, install WP once on classic, seed, then clone byte-identical state into the others. */
  async init() {
    dcInherit(['up', '-d', '--wait', 'db']);
    for (const db of VARIANT_DBS) {
      const r = mysql(`DROP DATABASE IF EXISTS ${db}; CREATE DATABASE ${db} CHARACTER SET utf8mb4; GRANT ALL ON ${db}.* TO 'wp'@'%'; FLUSH PRIVILEGES;`);
      if (r.code) throw new Error(r.stderr);
    }
    const must = (r, what) => { if (r.code) { console.error(r.stdout, r.stderr); throw new Error(what + ' failed'); } return r; };
    must(wp(['core', 'install', '--url=http://wp.test', '--title=WP Worker Lab', '--admin_user=admin', '--admin_password=admin-pass', '--admin_email=admin@wp.test', '--skip-email']), 'core install');
    must(wp(['theme', 'activate', 'ipsum']), 'theme activate');
    must(wp(['post', 'delete', '1', '2', '--force']), 'delete defaults');
    wp(['comment', 'delete', '1', '--force']); // already gone with post 1
    must(wp(['rewrite', 'structure', '/%postname%/']), 'permalinks');
    fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true });
    console.log(must(wp(['eval-file', '/lab/php/seed.php']), 'seed').stdout.trim());
    must(wp(['rewrite', 'flush', '--hard']), 'flush');
    const dump = must(dc(['exec', '-T', 'db', 'mariadb-dump', '-uroot', '-proot', '--single-transaction', 'wp_classic']), 'dump').stdout;
    fs.writeFileSync(path.join(ROOT, 'tmp', 'seed.sql'), dump);
    for (const db of VARIANT_DBS.slice(1)) must(dc(['exec', '-T', 'db', 'mariadb', '-uroot', '-proot', db], { input: dump }), 'clone ' + db);
    console.log('init done: 3 identical schemas', VARIANT_DBS.join(', '));
  },

  /** WooCommerce store: *_woo schemas = core seed + WooCommerce active + deterministic store data. Run the stack on it with LAB_DB_SUFFIX=_woo. */
  async 'init-woo'() {
    dcInherit(['up', '-d', '--wait', 'db']);
    const dbs = VARIANT_DBS.map((d) => d + '_woo');
    const core = fs.readFileSync(path.join(ROOT, 'tmp', 'seed.sql'));
    const must = (r, what) => { if (r.code) { console.error(r.stdout, r.stderr); throw new Error(what + ' failed'); } return r; };
    for (const db of dbs) must(mysql(`DROP DATABASE IF EXISTS ${db}; CREATE DATABASE ${db} CHARACTER SET utf8mb4; GRANT ALL ON ${db}.* TO 'wp'@'%'; FLUSH PRIVILEGES;`), 'create ' + db);
    must(dc(['exec', '-T', 'db', 'mariadb', '-uroot', '-proot', dbs[0]], { input: core }), 'load core seed');
    const w = (a) => wp(a, { db: dbs[0] });
    must(w(['plugin', 'activate', 'woocommerce']), 'activate woocommerce');
    console.log(must(w(['eval-file', '/lab/php/seed-woo.php']), 'seed woo').stdout.trim());
    must(w(['rewrite', 'flush', '--hard']), 'flush');
    const dump = must(dc(['exec', '-T', 'db', 'mariadb-dump', '-uroot', '-proot', '--single-transaction', dbs[0]]), 'dump').stdout;
    fs.writeFileSync(path.join(ROOT, 'tmp', 'seed-woo.sql'), dump);
    for (const db of dbs.slice(1)) must(dc(['exec', '-T', 'db', 'mariadb', '-uroot', '-proot', db], { input: dump }), 'clone ' + db);
    console.log('init-woo done:', dbs.join(', '), '| start the stack with LAB_DB_SUFFIX=_woo');
  },

  /** Reset every variant schema to the pristine seed (tmp/seed.sql). */
  async reset() {
    const dump = fs.readFileSync(path.join(ROOT, 'tmp', 'seed.sql'));
    for (const db of VARIANT_DBS) {
      mysql(`DROP DATABASE IF EXISTS ${db}; CREATE DATABASE ${db} CHARACTER SET utf8mb4; GRANT ALL ON ${db}.* TO 'wp'@'%';`);
      const r = dc(['exec', '-T', 'db', 'mariadb', '-uroot', '-proot', db], { input: dump });
      if (r.code) throw new Error(r.stderr);
    }
    console.log('reset done');
  },

  /** Regenerate worker/tripwire.json from the installed WordPress (review core changes first!). */
  async tripwire() {
    const r = wp(['eval-file', '/lab/php/tripwire-gen.php'], { db: 'wp_classic' });
    if (r.code) { console.error(r.stderr); throw new Error('tripwire gen failed'); }
    const json = r.stdout.slice(r.stdout.indexOf('{'));
    JSON.parse(json);
    fs.writeFileSync(path.join(ROOT, 'worker', 'tripwire.json'), json);
    console.log('wrote worker/tripwire.json'); console.log(json);
  },

  async probe() {
    for (const v of ['classic', 'worker', 'fpm']) {
      try { const r = await waitFor(v, { tries: 20 }); console.log(v.padEnd(8), r.body.toString()); } catch (e) { console.log(v, 'ERR', e.message); }
    }
  },
};

const [cmd, ...args] = process.argv.slice(2);
if (!cmds[cmd]) { console.error('commands:', Object.keys(cmds).join(' ')); process.exit(2); }
await cmds[cmd](args);
