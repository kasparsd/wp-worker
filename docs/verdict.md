# Verdict

**In short.** It works for core with the default block theme, and it works for WooCommerce with one plugin-specific profile. All correctness gates pass, and CPU per request drops about 7–14% against classic FrankenPHP and 5–12% against nginx + PHP-FPM on the front page, with throughput tied with FPM at saturation. WooCommerce shop and product pages use 12–15% less CPU than classic FrankenPHP, and the Store API about 5% less, which repeated runs cannot separate from noise. An [independent review](review.md) found the correctness gates weaker than first claimed. Plugins need a reset contract. Without one, each plugin is a separate piece of work that is only done when a differential test passes. Read on for the evidence, the cost, and what to do next.

## Is it viable for core-only? Yes, with a measured but modest win.

**Correctness (all four gates pass on the final build; details in [results.md](results.md)):**

| gate | result |
|---|---|
| 1 differential vs classic FrankenPHP | 455/455 identical (5 rounds), re-run 273/273 (3 rounds), 273/273 with 4 worker threads and 273/273 strict, 0 differences on the 420 and 252 worker-served requests. 7 steps are served by the classic route inside the worker variant and are not evidence for the worker. All re-run on the final build, after the `wp_loaded` and late-class changes. |
| 2 isolation | PASS: 600 interleaved requests over 5 identities, 40 after `wp_die`/redirect/`exit`, 1500 concurrent; again with 4 threads per pool and 3000 concurrent. Negative controls (`naked`, `l2,l3`) fail with 1190 and 1335 detected leaks respectively, so the test can see a leak. Each of 7 deliberately disabled reset steps is caught by at least one gate (mutation tests; the control with nothing disabled passes). |
| 3 soak | PASS: 12,000 requests, 8 worker threads, 0 5xx, hook/callback/enqueue/global/graph counts constant. RSS slope after warm-up varied between runs: three runs on the final build gave 99, 244 and 146 kB per 1000 requests, and 66, 20 and −43 in the second half alone (earlier builds: 56 and 290; 19.5 and 27). There is no trend, but 12,000 requests over 8 threads is only about 1,500 per thread, and the 160 MB recycle limit was never reached. |
| 4 DB failure | PASS: killed connections, idle drop, kill during a burst: all 200. Full outage: 503s (plus 500 on in-flight requests), first 200 about 2.4 s after the DB returned, clean output after. |

Not shown by any of this: that the worker is safe over days (12k requests is ten minutes of production traffic), or on Linux bare metal.

**Performance** (Docker Desktop VM, 3-CPU cap per app container, 8 threads per variant, 3 × 15 s per cell, medians; ranges in results.md):

| front page | classic FrankenPHP | nginx + FPM | worker |
|---|---|---|---|
| c=1 p50 | 45.4 ms | 45.6 | **39.5** |
| c=1 CPU per request | 43.2 ms | 45.0 | **39.4** |
| c=32 req/s | 65.8 | 69.5 | **70.7** |
| c=32 CPU per request | 47.4 ms | 46.4 | **44.1** |
| c=128 req/s | 67.0 | **76.3** | 75.9 |

- Worker vs classic FrankenPHP on the front page: **1.07–1.13× throughput, 0.87–0.90× p50, 0.86–0.93× CPU per request** (the CPU gap grows with concurrency because classic's per-request CPU rises from 43 to 52 ms at c=128). On REST the gain is 1.01–1.24× throughput and shrinks to nothing at c=128.
- Worker vs a tuned **nginx + PHP-FPM**: faster at concurrency 1 (−13% p50, −12% CPU), then **at parity at saturation** on the front page (75.9 vs 76.3 req/s at c=128) and **behind on REST** at c=32 and c=128 (117.4 vs 121.7 and 116.0 vs 131.3 req/s). Beating classic FrankenPHP mostly shows that classic FrankenPHP is slower than FPM here (ZTS vs NTS is a confound I could not remove).
- A control with 3 threads everywhere (5 runs, c=32, front page) gave classic 50.9 ms, FPM 48.0 and worker 40.2: **21% and 16% below**. The worker's CPU per request is stable between sessions (39.6, 40.2 in two runs); the baselines are not (classic 44.3 then 50.9, FPM 41.3 then 48.0, the first set from an earlier run of the same control on a previous build, no longer in `results/`). So the size of the saving depends on the day as much as on the design: treat it as 5–20%.
- The ceiling is Amdahl, and Phase 0 measured it before any worker code existed: boot to `wp_loaded` is ~9 ms of a 28–48 ms request (18–32%). The worker removes ~9 ms and adds ~2.1 ms of reset (restore 1.04, prime+guards 0.74, unwind 0.24, replay 0.07): net ~7 ms, which matches the measured CPU delta (43.2 → 39.4 at c=1, with the reset timings from the earlier profile). The remaining ~37 ms is block rendering and SQL (`wpdb::_do_query` is the largest self-time at 9.4%); a worker cannot touch that.
- Memory is higher: cgroup memory after the run was 191–236 MB for the worker vs 85–146 for classic and FPM. That figure includes page cache and the pool sizes differ, so it is indicative only. Each worker thread holds its own booted WordPress and snapshot; the soak measured about 270 MB process RSS for 8 threads.
- The load generator was not the bottleneck: ≤1.9% of a core against 35k rps (static) and 19k rps (trivial PHP) ceilings; WordPress cells were bounded by the container CPU cap (~70 rps ≈ 3 CPU / 43 ms).

**WooCommerce 11.4.1** (24 simple and 2 variable products, 2 customers, a coupon, Cash on Delivery; 3 threads everywhere, c=32, 3 × 12 s):

| page | classic CPU ms/req | FPM | worker | worker vs classic |
|---|---|---|---|---|
| `/shop/` | 108.0 | 123.4 | **95.1** | −12% |
| product page | 83.5 | 86.0 | **71.1** | −15% |
| Store API `/products` | 43.2 | 44.7 | **40.9** | −5% |

A store page costs about twice a core page, and the worker saves 12–13 ms per request on the HTML pages, about the same boot-sized amount as on core. The Store API is a REST call with little to render. In this 3-run cell the ranges do not overlap (worker 40.6–41.3, classic 41.9–43.3). A separate 5-run measurement gave worker 43.0, FPM 43.1 and classic 44.9 ms with overlapping ranges, so I would not claim a gain there.

It will not make WordPress dramatically faster. A 5–20% CPU reduction and about 13% lower single-request latency on uncached pages is real and reproducible here; page caching or a persistent object cache gives far more. If the page is cached, the worker's saving shrinks toward the boot cost alone, which is untested here.

## The cost of that win

1. A ~1,200-line file (`worker/worker.php`) that knows WordPress internals, and copies three pieces of core logic (REST `die()` path, browser-sniff globals, `load_template` handling). The tripwire makes drift loud, not impossible.
2. A patched `uopz` build in the image.
3. A snapshot of 630 objects (1,991 with WooCommerce) and 101 function statics, restored each request; the census tool is required to keep that honest.
4. Admin and login are excluded; operationally this is two request paths.
5. A profile per plugin that derives request state in `init` (about 50 lines for WooCommerce), and the tests that tell you whether one is needed.

## Does each plugin need its own rules? What WooCommerce showed

The reset is generic. Knowing what a plugin does at `init` is per plugin. Adding WooCommerce 11.4.1 took three kinds of change, and only the last is plugin-specific.

| kind | WooCommerce needed | per plugin? |
|---|---|---|
| **Generic reset** (hooks, globals, object graph, class statics, function statics) | Four additions to the worker: reset statics of classes loaded after the checkpoint, walk objects held only in function statics, fire `wp_loaded` per request, rebuild core-baked identity (nonce, user id, locale) in `WP_Scripts`. No WooCommerce-specific line. | No. Written once, tested on core and on the store. |
| **Site configuration** | A constant allowlist (`DONOTCACHEPAGE`, `DONOTCACHEOBJECT`, `DONOTCACHEDB`, `FS_CHMOD_DIR`, `FS_CHMOD_FILE`), the drift watch list (`rewrite_rules` needed a seed fix, not a rule) and routing for admin and login. | Per site, a handful of lines. Anything not listed recycles the worker, which is safe. |
| **A profile** (`worker/profiles/woocommerce.php`, about 50 lines) | Rebuild session, customer and cart per request; re-bake the Store API nonce; load the admin features for `manage_woocommerce` users. | Yes, but only for a plugin that derives request state inside `init`, which the worker runs once. |

Nothing tells you in advance whether a plugin needs a profile. Five checks do, and they found everything above:

1. the **differential** (classic vs worker, same script, different identities);
2. an **oracle** for the plugin's own state (here: the cart must equal a model);
3. a **per-user check** on anything that looks like a secret (nonces);
4. the **hook diff** (`tools/hook-diff.mjs`): hooks that classic has and the worker lacks, per identity;
5. the **census**: state left dirty after reset.

None of the three profile entries was found by reading the plugin. The cart bug showed up as an empty cart, the nonce bug as three users sharing one nonce, the admin hooks as 84 missing hooks for one identity and none for the others.

**Combinations.** Profiles load only for active plugins and do not depend on each other, so the work is linear in plugins, not in combinations. That is a design property, not a test result: only one plugin was tested. Two plugins that both rebuild the same request state would need checking, and a plugin with no profile that bakes request data into something other than `WP_Scripts` is silently wrong until a differential test catches it. The tests above are the cost of enabling a plugin, not a one-off.

**What is left after all of it:** with classmap preload, the census reports no state left dirty on store traffic apart from the allowlisted flags. Without preload, two function statics in late-loaded classes are caches that cannot be reset (counted, reported, benign here). The drift guard cost 8 redirects in 300 steps (the first request after an option changed), which a browser follows and a client that does not follow redirects does not.

## What would make it safe for plugins: a reset contract

Core-owned, Symfony-style (`kernel.reset` / `ResetInterface`):

1. `wp_register_reset( callable $reset, array $args = [] )`: plugins register one callback that returns state to its post-boot value. The worker calls them in registration order after its own restore. Core registers its own (replacing most of what `State::restore` does by reflection).
2. A header `Worker-Safe: yes` (or `add_theme_support`-style `add_plugin_support('worker')`); the worker boots only with an allowlist and fails closed (503) on an active plugin that has neither the header nor a verified census entry. Same fail-closed principle as the tripwire.
3. Request-scoped constants replaced by functions: `wp_is_rest_request()`, `wp_doing_ajax()`, `wp_doing_cron()` already exist for some; `REST_REQUEST` is the model for routing-defined pools, which is what this design uses, but the contract should make plugins use the functions.
4. `wp_exit()` instead of `exit` in core and a documented "throw `WpExit`" convention, so `exit` stops being a restart.
5. A published CI check: run `tools/census.mjs` with the plugin active; zero residual items is the pass criterion (the exact criterion used here for core).
6. Core fixes that remove the need for `uopz`: a resettable counter for `wp_unique_id()` and the media counter (a function static is invisible to everything), and `load_template` using a request-scoped include guard.

7. A core action fired at the start of every request in a long-lived process (a `wp_request_start`), documented as the place to build request-scoped objects. It would replace the profile: WooCommerce's three entries are exactly what that action would hold.

Items 1 and 5 together are what makes a plugin author's opt-in cheap and testable; 2 is what makes a site owner's mistake non-catastrophic. Fork-per-request (see design.md) is the alternative that needs no contract, at a lower speedup.

## Recommendation

- **Core-only, block theme, uncached traffic, ≥ a few hundred req/s per box:** worth running, gain is about 5–20% CPU. Not worth the maintenance if the site already has page caching.
- **WooCommerce, uncached store pages:** works in the tested configuration (Cash on Delivery, no tax, no remote payment gateway) and saves 12–15% CPU on shop and product pages. The Store API shows no reliable gain. Keep the admin and checkout-payment paths on the classic route until a real gateway has been tested.
- **Any other plugin:** do not enable it without running the five checks above against that plugin. Write a profile if one fails. Land the reset contract (1, 2, 5, 7) in plugins you control.
- **Next experiments, in value order:** (a) the same benchmark on Linux bare metal with FPM and FrankenPHP on the same ZTS/NTS build to remove the confound; (b) a second and third plugin, and a combination with WooCommerce, to test the claim that profiles compose; (c) a persistent object cache and a page cache on top, to see how much of the boot saving survives; (d) a 24 h soak under mixed traffic with periodic option changes; (e) a payment gateway that makes a remote call.
