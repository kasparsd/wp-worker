# wp-worker: proposal

Status: proposal. Nothing here is built or measured yet. Claims about WordPress or FrankenPHP internals are from memory and are tagged **[verify]**. Phase 0 and Phase 1 exist to turn them into facts.

## 1. Thesis

The product is not "a fast worker". The product is **a worker whose isolation is demonstrated, and which fails closed**. Speed is only interesting if the isolation tests pass.

Three principles:

1. **The database is the source of truth.** Anything in worker memory derived from the DB (options, rewrite rules, roles, theme, objects) can be stale, because other workers and wp-admin write to the DB. Per request we either revalidate it or recycle the worker. We never trust it.
2. **Constants are pool-scoped, not request-scoped.** `define()` can't be undone, so we don't fight it. We route by request class (front, REST, admin) into separate worker pools, and each pool defines its class constants once at boot.
3. **When in doubt, die.** Any anomaly (drift, leak canary, `exit` we didn't intercept, DB error, N requests, memory ceiling) ends the worker and FrankenPHP restarts it. A restart costs one boot, which is exactly what classic mode pays on every request. So the worst case is a classic-speed request, not a wrong response.

## 2. Spec review: where I'd adjust

| Spec says | Proposal |
|---|---|
| Try approaches 1→4 and stop at the first that passes | 1 and 2 are **complementary layers**, not alternatives. 1 gives re-entry, 2 gives restore. Both go in. Approach 4 (core patch) stays unused unless a gate fails. |
| Fork-per-request as a measured alternative | Not possible *inside* FrankenPHP (ZTS threads in a Go runtime, `pcntl_fork` is unsafe there). It needs its own harness: PHP-CLI parent + `pcntl_fork` + a tiny HTTP front. I'd build it as a **time-boxed spike** and use it as the isolation oracle and the ceiling. If it captures most of the gain with zero leak risk, the worker may not be worth shipping. |
| Differential list includes `wp-login.php`, admin, POST | Probably can't run in-worker: these are top-level scripts that declare functions and `exit` everywhere, so a second `include` fatals **[verify]**. Plan: front + REST in worker, admin/login on the classic route. The report must say "delegated to classic", not claim a pass. |
| 10,000-request soak | Keep it as the gate. Add a 100k run for slope, because allocator fragmentation hides in short runs. |
| Benchmarks | Host is Apple Silicon + Docker Desktop (6 CPUs, 8 GB VM). That is fine for correctness work and not for credible numbers. Run benchmarks on a Linux box (cloud VM, pinned cores, loadgen on separate cores), and say so in the caveats. |
| "Never report a number no run produced" | Enforce mechanically: every number in the report is rendered from `results/*.json` by a script. No hand-typed figures. |

## 3. The onion

Each layer is a separate opt-in (env flag or file), so we can enable them one at a time and see which one fixes which failure.

```
L0  Classic FrankenPHP          baseline + differential oracle. No worker.
L1  Naked worker                boot once, loop handle_request. Expected to FAIL.
                                Purpose: leak detector, generates the empirical inventory.
L2  Request surface             superglobals, wp_magic_quotes, $_REQUEST, headers,
                                output buffers, php://input, http_response_code.
L3  Control flow                exit/die/wp_die/wp_redirect/REST die() -> clean end-of-request.
L4  WordPress state restore     fresh WP/WP_Query objects, hook snapshot/restore, counters,
                                object cache, current user, enqueue lists, class statics.
L5  Resources + drift guard     DB reconnect, alloptions fingerprint, recycle triggers.
L6  Census (test-mode only)     per-request diff of globals/statics/class statics/constants.
                                The CI gate that fails on unexplained state change.
L7  Runtime (only if needed)    uopz / Go-side hooks. Not planned for MVP.
```

Deliverable shape: one file `worker/worker.php` (L2–L6 as clearly separated sections) plus config. L6 is loaded only in test mode.

### Checkpoint and re-entry **[verify against wp-settings.php]**

- Boot once through `after_setup_theme` (theme loaded, default hooks registered), then fire `init` and `wp_loaded` once as an anonymous request.
- Per request: restore snapshot, populate request input, run `WP::init()` (current user is determined here), re-run the **enumerated list** of request-dependent `init`/`wp_loaded` callbacks, then `wp()` and the template loader.
- The risk is that "request-dependent `init` callbacks" in core is a list I can only get by reading source. The alternative is refiring all of `init` per request. Phase 0 measures that cost. If it is ~1–2 ms, refiring is the agnostic choice and the enumerated list is dropped.

### Control flow without core edits **[verify]**

- `wp_die()`: override `wp_die_handler` and the ajax/json/jsonp/xmlrpc variants with filters that throw `RequestEnd`.
- `wp_redirect()`: throw from the `wp_redirect` filter, which fires before the caller's `exit` is reached. Emit the Location header ourselves.
- REST: `rest_api_loaded()` ends with `die()`. Unhook it at priority and run an 8-line equivalent (`serve_request`, then throw). It duplicates a core function, so the tripwire below guards it.
- Residual `exit`: FrankenPHP most likely ends the request and restarts the worker script. That is the safe fallback. Phase 0 spike confirms the exact semantics on the pinned version.

### Constants by pool

| Pool | Boot-time constants | Routes |
|---|---|---|
| front | `WP_USE_THEMES` | everything not below |
| rest | `REST_REQUEST` defined *after* `wp_loaded` (matches real ordering) | `/wp-json/*`, `?rest_route=` |
| classic | none (no worker) | `wp-admin/*`, `wp-login.php`, `admin-ajax.php`, cron, xmlrpc |

This needs FrankenPHP's multi-worker `match` routing **[verify on pinned version]**. Fallback: a Caddy `handle` per class pointing at a different worker file.

### Drift and recycle (L5)

Per request: run the normal `alloptions` load (one query), hash a watch-list (`active_plugins`, `template`, `stylesheet`, `rewrite_rules`, `permalink_structure`, `siteurl`, `home`, `WPLANG`, `wp_user_roles`) and compare with the boot value. Mismatch means finish this request, then exit. This is how an edit made in wp-admin reaches every worker without core changes.

Other recycle triggers: `max_requests`, memory ceiling, census anomaly, uncaught throwable, DB error 2006/2013 (reconnect once, otherwise exit), any `exit` that bypassed L3.

### Tripwire

At boot, fingerprint the core functions and files we shadow or depend on (`rest_api_loaded`, `wp-settings.php` boot order, `WP::main`). Refuse to start on mismatch with the pinned WP version. This turns "WordPress upgrade silently breaks isolation" into a loud failure.

## 4. Inventory method (before any solution)

Spec asks for the inventory from reading source. I'd produce it two ways and reconcile them:

1. **Read**: `grep` core for `global $`, `static $`, `define(`, `exit|die`, `register_shutdown_function`, `ob_start`, class `static` properties. One row per hit that matters.
2. **Measure** (L1 + L6): run the naked worker through a request mix, and after each request diff `$GLOBALS`, `ReflectionFunction::getStaticVariables()` for every user function, `ReflectionClass::getStaticProperties()` for every class, and `get_defined_constants(true)['user']`. Anything that changes and isn't in the table is a gap in the table.

Row format: `item | where | scope (request/boot/derived-from-DB) | reset | evidence (file:line, test id)`.

Known non-obvious entries I expect: `WP_Style_Engine_CSS_Rules_Store` and `WP_Block_Supports` (accumulate across renders), `WP_Theme_JSON_Resolver` statics, `WP_Interactivity_API` state, `$l10n` / locale switcher (per-user language leak, a no-op with en_US only), `WP_Session_Tokens` instances, `wp_magic_quotes()` slashing `$_GET/$_POST/$_COOKIE/$_SERVER` in place. Function-level `static` vars can be read by reflection but not reset without `uopz`; those get classified as "pure memo of boot data" (leave) or "mutable" (needs L7).

## 5. Docker and Composer

```
composer.json            roots/wordpress-no-content, wp-cli/wp-cli-bundle,
                         wpackagist-theme/<default block theme> ; composer.lock pinned
docker/
  compose.yml            db, classic (frankenphp), worker (frankenphp), fpm (nginx+php-fpm), loadgen
  Dockerfile.frankenphp  pinned by digest; ext: mysqli, opcache, zend.assertions off
  Dockerfile.fpm
  php.ini                ONE file mounted into all three: identical opcache settings
  Caddyfile.classic / Caddyfile.worker / nginx.conf
worker/worker.php        the deliverable
scripts/                 seed.sh (wp-cli install + deterministic fixture), snapshot/restore DB
tests/{diff,isolation,soak,failure,bench}/
results/*.json           only source of numbers
docs/inventory.md
```

Decisions:

- **Core stays unmodified by construction**: WP lives in `vendor/`, mounted read-only. `wp-config.php` and `worker.php` live in our repo.
- **Same bytes in all variants**: `WP_HOME`/`WP_SITEURL` set from env to one fixed hostname, tests send `Host:` to every variant. One seeded SQL dump restored into one schema per variant, so state is identical and variants can't interfere.
- **Determinism for the diff test**: fixed fixture (WXR import with pinned dates), `DISABLE_WP_CRON`, auto-updates off, pinned locale. Normalize only nonces, timestamps and `?ver=`. Compare status, body and a header allowlist.
- **Parity**: same thread/child counts across the three cases (`num_threads` = worker `num` = `pm.max_children`), same OPcache ini. A `probe.php` outside WP asserts `opcache_enabled`, `validate_timestamps`, JIT state per variant and writes it into the results.
- **Bind mounts on macOS are slow**: for anything timed, bake code into the image or use named volumes.
- **Pin**: PHP, FrankenPHP, MariaDB (digest), WP (composer.lock), loadgen version.
- **Loadgen**: `oha` or `wrk2` on its own cores; record loadgen CPU to answer "is the generator the bottleneck".
- **CPU per request**: cgroup `cpu.stat usage_usec` delta divided by request count, not `docker stats` sampling.
- **Profiling**: Excimer or SPX for PHP, `perf` and Caddy's pprof for the Go/C side, to split the remaining time into boot-saved, template render, DB, and framework overhead.

## 6. Phases and gates

| Phase | Work | Gate to continue |
|---|---|---|
| 0. Truth spike | Env up, L0 only. Seed. Time boot phases (mu-plugin on `muplugins_loaded`, `after_setup_theme`, `init`, `wp_loaded`, `template_redirect`, shutdown). Spike `exit` behavior and multi-worker routing on the pinned FrankenPHP. | If boot-through-checkpoint is a small fraction of a front-page request, stop and report that finding. That is a valid MVP outcome. |
| 1. Naked worker | L1 + L6 census over the request mix. Produce `inventory.md`. | Inventory reconciled (read vs measured). |
| 2. Make anonymous front + REST correct | L2–L5. Differential test green for the in-scope routes. | Differential passes. |
| 3. Identity | Logged-in subscriber/admin on front and REST, interleaved with anonymous. | Isolation test passes. If not: **stop and say so**, per spec. |
| 4. Soak + failure | 10k then 100k soak, DB kill, drift (edit option via classic, observe workers recycle). | Flat memory slope, no hook/enqueue growth, clean recovery. |
| 5. Bench + fork spike | 3 cases × concurrency 1/32/128 × front/REST, ≥3 runs. Fork prototype as ceiling. | None. Report. |
| 6. Verdict | Viability, plugin residual risk, reset contract proposal. | |

## 7. Plugin story (for the verdict, not the MVP)

Core-only isolation works because we can enumerate core. A plugin adds unknown globals, statics, hooks and `exit` calls. What would make it safe: a **reset contract** like Symfony's `kernel.reset`. For example a `wp_worker_reset` action plus a `ResetInterface`-style registration, with the L6 census running in CI against each plugin. Without opt-in from a plugin, the default would be "fork-per-request or classic".

## 8. Open items I'd confirm in Phase 0

- Does the pinned FrankenPHP restart or end the request on `exit` inside a worker, and what does it log.
- Multi-worker `match` support, `max_requests`, and whether superglobals (`$_SERVER` etc.) are rebuilt per `frankenphp_handle_request`.
- Whether `php://input` is readable per request in worker mode.
- Which default block theme the pinned WP ships, and `WP_DEFAULT_THEME`.
- Host PHP here is 8.6 NTS for wp-cli/composer on the host only. The runtime PHP is whatever the pinned FrankenPHP image ships, so it must match what WP supports.
