# Design: WordPress core in a FrankenPHP worker, no core edits

Everything here is backed by a file in `results/` (rendered in [results.md](results.md)) or by the inventory ([inventory.md](inventory.md)).

**In short.** One file boots WordPress once and restores a snapshot after every request. Each reset step is a layer you can switch off, and each was kept only because switching it off made a test fail. The two designs that lost, fork-per-request and a core patch, are at the end.

## What was built

One file, `worker/worker.php` (+ `worker/tripwire.php`/`tripwire.json`), loaded by FrankenPHP's `worker` directive. WordPress core is untouched (approach 4 was never reached).

```
boot once            wp-config → wp-settings (up to, not including, wp_loaded; as an anonymous GET /) → checkpoint (snapshot)
per request          restore → prime request surface → guards → profile replay → wp_loaded → wp() → template-loader → shutdown → (recycle?)
```

It is built as onion layers so each one can be switched off and its necessity measured (`WP_WORKER_LAYERS`):

| layer | does | proven necessary by |
|---|---|---|
| L0 classic | FrankenPHP without a worker | baseline |
| L1 naked worker | boot once, loop | census: 157 dirty items; isolation negative control: 1190 failures |
| L2 request surface | `$_SERVER` front-controller values, `wp_fix_server_vars`, `wp_magic_quotes`, browser globals | negative control `l2,l3`: 1335 failures (identity sticks without L4) |
| L3 control flow | `wp_die`/redirect/HEAD/REST-`die()` become an exception; `load_template` re-includes | differential gate (feeds returned 0 bytes on request 2 before this) |
| L4 state restore | hooks, globals, object graph, class statics, function statics, `$wp`, identity, cache | census: **0 residual** items after reset |
| L5 guards | DB readiness (503), option drift (307+recycle), memory/max-request recycling, boot tripwire | failure gate; tripwire positive and negative tests |
| L6 census | fingerprint everything before/after reset (test only) | `tools/census.mjs` |

Routing is part of the design (`docker/Caddyfile.worker`): constants cannot be undefined, so they became **pool properties**. `front` and `rest` pools are separate workers; `REST_REQUEST` is defined once, in the rest pool, after `wp_loaded`. `/wp-admin`, `wp-login.php`, `wp-cron`, `xmlrpc`, `wp-comments-post` and preview/customizer requests go to plain classic mode (`WP_ADMIN`, `DOING_AJAX`, … are per-request constants, and admin pages are not what a worker accelerates).

Principles that decided every judgement call:

1. **The DB is the source of truth.** Anything in memory derived from it is revalidated per request or the worker recycles (option drift list, `$wpdb->ready`).
2. **When in doubt, recycle.** `exit` ends the script and FrankenPHP restarts the worker: always safe, costs one boot. The worker uses it deliberately (uncaught throwable, nested `wp_die`, DB gone-away, memory over limit, drift).
3. **Fail closed.** If the core code the worker mirrors changed (tripwire), or the DB is down, answer 503; never serve a possibly wrong page.

## Why this design (approach 1 + 2, plus a thin slice of 3)

Spec order was: 1 single-file injection → 2 snapshot/restore → 3 runtime support → 4 core patch. The result is a composition, and it was forced by evidence, not chosen up front:

| approach | verdict | evidence |
|---|---|---|
| **1. Single file, re-enter at `wp()`** | **Used as the skeleton**, but alone it fails the gate. | A naked worker dirties 157 items per request mix and leaks identities (1190 isolation failures). The hand-written reset list (what the inventory predicts) is incomplete by construction: the census found state (e.g. `WP_Style_Engine_CSS_Rules_Store::$stores`, ~1.5 KB/request of output growth) that reading the source had missed. |
| **2. Snapshot and restore** | **Used for everything it can express**: globals, `WP_Hook` tables, a depth-8 object graph (630 objects), class statics. Restore costs ~1.0 ms/request. | census: 209 items dirtied, 0 residual. |
| **3a. `uopz` for static variables** | **Used, minimally.** | Function-level `static` variables cannot be reset from userland (101 function/method statics; 15 change in the mix, including `wp_unique_id` and the lazy-loading media counter, which change rendered HTML). Needed: `uopz_set_static`, plus one small C addition (`uopz_forget_include`). |
| 3b. Go/FrankenPHP-side changes | **Not needed.** | FrankenPHP already repopulates superglobals and treats `exit` as "finish response, restart worker" (`docs/phase0-spike.md`). |
| 3c. Fork-per-request | **Measured, rejected as primary.** | See below. Kept as the fallback if plugin risk dominates. |
| 4. Core patch | **Never reached.** | Every item in the inventory has a non-patch handling. |

### `uopz` is a custom build

Stock `uopz` 7.1.1 does not build on PHP 8.4 (`ZEND_EXIT` removed) and, when loaded, **doubled** PHP execution time in our image (observed during development in classic mode: 82.6 ms vs 49.7 ms per front-page request; these two figures were not saved to a results file; it installs VM opcode handlers and an `execute_internal` hook and weakens OPcache's optimiser on every request). `docker/uopz-build.sh` builds a "light" variant: no handlers, no executor hook, no RINIT optimiser changes, and one added function. Measured overhead of the light build: none measurable (−3.9% and +1.2% on two pages, within noise; `results/uopz-overhead.json`). Anyone reproducing this must understand it is **a patched extension**, not stock `uopz`. This is the single biggest non-core dependency and is called out in the verdict.

### Rejected: fork-per-request (measured)

`tools/php/fork-spike.php`: PHP 8.4 NTS CLI parent boots WP to `wp_loaded` once, forks per request, child connects to MariaDB itself and exits. FrankenPHP (ZTS) cannot fork, so this needs its own HTTP front, which this spike does not include.

- Isolation is by construction, which is its real appeal.
- Front page p50: **43.2 ms** per request without any HTTP layer, vs classic 47.7 and the worker 39.4 (those two include HTTP). Single post: 38.0 ms.
- It saves less than the worker because each child pays for a new DB connection (parent can hold none: a shared socket is shared state), copy-on-write page faults on a warm heap, and process teardown.
- A warm parent also freezes its object cache (`alloptions`), so it needs the same drift guard as the worker.
- REST was not measured: `rest_api_loaded` calls `die()` inside the child before it reports.

Conclusion: no gain over the worker on speed, no need for it on isolation for core. It remains the credible plan B for plugin-heavy sites (strong isolation, lower speedup).

## The plugin layer (added after the WooCommerce test)

Adding WooCommerce 11.4.1 broke the core-only design in five ways. Each fix is generic except the last, and each was found by a test, not by reading the plugin.

| what broke | cause | fix | found by |
|---|---|---|---|
| Add-to-cart and checkout did nothing | Plugins process the request in `wp_loaded` callbacks. The worker had fired `wp_loaded` once, at boot | The boot halts just before `wp_loaded`, and it fires on every request, as in classic | the cart oracle |
| Product page lost its block state from the second request | A class first loaded after the checkpoint keeps its static properties, because the snapshot only knows classes declared at the checkpoint | After each request, reset the statics of every late-declared class to its declared defaults | the differential (154,541 vs 142,232 bytes) |
| `StoreApi::container` stayed dirty | Objects reachable only through a function or method static were not in the object graph | Walk function-static values into the graph (630 → 1,991 objects with WooCommerce) | the census |
| A request set `DONOTCACHEPAGE`, `DONOTCACHEDB` and friends | A constant cannot be undefined | Constant policy: an allowlist of harmless flags, and anything else recycles the worker | the census |
| Every user got the anonymous visitor's nonce and `userId = 0` | Core and WooCommerce Blocks bake the user id, locale and nonces into registered scripts when they are built or registered at `init`, which ran once at boot | Core part: for logged-in requests, build a fresh `WP_Scripts`, diff its baked values against a boot-time one, and patch the differences into the restored object. Plugin part: a profile | the differential, then a per-user nonce check |

**Profiles.** `worker/profiles/<plugin>.php` returns a plugin basename and a list of callables to run on every request, after the generic restore and before `wp_loaded`. It is loaded only while that plugin is active. A profile exists for a plugin that derives request state inside `init`, which the worker runs once. The WooCommerce profile does three things:

1. Rebuilds `WC()->session`, `customer` and `cart` from this request's cookies. It first unhooks the stale objects' callbacks, or their `shutdown` handlers would save the boot visitor's cart over the real one.
2. Re-bakes the Store API nonce and timestamp that `AssetsController::register_assets()` writes into an inline script at `init`.
3. For users who can `manage_woocommerce`, runs `Features::load_features()` and the init callbacks it registers. WooCommerce decides at `init`, from the current user, whether to load its admin features on the front end, and the worker had decided as an anonymous visitor. 84 hooks were missing for the admin identity and none for anyone else.

**Finding what a profile needs.** `node tools/hook-diff.mjs` dumps every registered hook at `template_redirect` for each identity and URL, on classic and on the worker, and lists the difference. Core alone has none. The store has 84 for the admin identity before the profile and none after. The differential and the oracle find data baked in at boot, which hooks do not show. Together they are the check for a new plugin, not a rule list.

**Optional preload.** `WP_WORKER_PRELOAD=classmap` declares every class in an active plugin's Composer classmap before the checkpoint, so the snapshot sees their statics. WooCommerce preloaded 1,507 classes and skipped 6. Without it, two function statics in late-loaded classes can't be reset (reported as `late_fstatics_unresettable`), because their initial values are unknowable after the fact. With it, the census has no residual beyond the allowlisted flags.

## Known limitations (recorded, not hidden)

- Admin, login, cron, XML-RPC, comment posting and previews are **not** served by the worker (classic route). The differential test does not exercise the worker for those 7 steps (`delegatedToClassicRoute`).
- `exit`/`die` anywhere not intercepted (e.g. `/wp-sitemap.xml`) restarts the worker: correct, but a full boot per such request.
- Option drift (theme switch, permalink change, plugin (de)activation, role edit) is handled by a 307 self-redirect plus recycle: the first request after a change costs a redirect.
- `load_template()` always behaves as `require` in the worker, via the core action `wp_before_load_template`. Template files with top-level side effects therefore run on every request, as they do classically.
- Core code mirrored in the worker (REST `die()` path, browser-sniff globals) is guarded by the tripwire: a WordPress upgrade makes the worker refuse to serve until a human re-reviews and regenerates `worker/tripwire.json` (`node tools/lab.mjs tripwire`).
- Class and function statics reset requires the patched `uopz`.
- Tested only on macOS Docker Desktop (arm64), PHP 8.4 ZTS, MariaDB 11.4, block theme `ipsum`, and one plugin (WooCommerce 11.4.1, Cash on Delivery, no tax, no payment gateway with a remote call).
- A plugin that bakes request data at `init` into something other than `WP_Scripts` (a styles registry, an option cached in an object, a rendered string) needs a profile. Nothing detects it except the differential and the oracle.
- `wp_loaded` now fires per request. Core's own callbacks on it ran once at boot before; the core gates were re-run after the change (see results).
