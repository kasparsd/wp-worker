# Verdict

**In short.** It works for core with the default block theme: all four correctness gates pass, and CPU per request drops 10–15% against classic FrankenPHP and 4–8% against nginx + PHP-FPM, and throughput ties FPM at saturation. An [independent review](review.md) found the correctness gates weaker than first claimed. Plugins are the open risk, and a reset contract is the fix. Read on for the evidence, the cost, and what to do next.

## Is it viable for core-only? Yes, with a measured but modest win.

**Correctness (all four gates pass on the final build; details in [results.md](results.md)):**

| gate | result |
|---|---|
| 1 differential vs classic FrankenPHP | 455/455 identical (5 rounds), re-run 273/273 (3 rounds), 0 differences on the 420 and 252 worker-served requests. 7 steps are served by the classic route inside the worker variant and are not evidence for the worker. |
| 2 isolation | PASS: 600 interleaved requests over 5 identities, 40 after `wp_die`/redirect/`exit`, 1500 concurrent. Negative controls (`naked`, `l2,l3`) fail with 1190 and 1335 detected leaks respectively, so the test can see a leak. |
| 3 soak | PASS: 12,000 requests, 8 worker threads, 0 5xx, hook/callback/enqueue/global/graph counts constant, RSS slope 56 kB per 1000 requests after warm-up, 19.5 kB in the second half alone (an earlier 15,000-request run: 290 and 27). Both are small, but 12,000 requests over 8 threads is only about 1,500 per thread, and the 160 MB recycle limit was never reached. |
| 4 DB failure | PASS: killed connections, idle drop, kill during a burst: all 200. Full outage: 503s (plus 500 on in-flight requests), first 200 about 2.4 s after the DB returned, clean output after. |

Not shown by any of this: that the worker is safe over days (12k requests is ten minutes of production traffic), or on Linux bare metal.

**Performance** (Docker Desktop VM, 3-CPU cap per app container, 3 × 15 s per cell, medians; ranges in results.md):

| front page | classic FrankenPHP | nginx + FPM | worker |
|---|---|---|---|
| c=1 p50 | 47.7 ms | 44.8 | **39.4** |
| c=1 CPU per request | 45.3 ms | 41.4 | **38.4** |
| c=32 req/s | 57.9 | 74.7 | **77.7** |
| c=128 req/s | 71.3 | 81.6 | **84.0** (range 72.9–84.5) |

- Worker vs classic FrankenPHP: **1.18–1.34× throughput, 0.75–0.84× p50, 0.74–0.85× CPU per request** on the front page; 1.10–1.33× on REST. The 0.74 is partly classic inflating at 8 threads on a 3-CPU quota (54 ms CPU per request at c=32 vs 45 at c=1). A control with 3 threads everywhere gives classic 44.3 ms, FPM 41.3 and worker 39.6: 11% and 4% below. Against FPM the front-page CPU ratio is 0.92–0.93.
- Worker vs a tuned **nginx + PHP-FPM**: faster at concurrency 1 (−12% p50), **at parity at saturation**. On REST at c=32 and c=128 FPM is slightly *ahead* (129.9 vs 128.6 and 138.6 vs 134.6 req/s). Beating classic FrankenPHP mostly shows that classic FrankenPHP is slower than FPM here (ZTS vs NTS is a confound I could not remove).
- The ceiling is Amdahl, and Phase 0 measured it before any worker code existed: boot to `wp_loaded` is ~9 ms of a 28–48 ms request (18–32%). The worker removes ~9 ms and adds ~2.1 ms of reset (restore 1.04, prime+guards 0.74, unwind 0.24, replay 0.07): net ~7 ms, which matches the measured CPU delta (45.3 → 38.4). The remaining ~37 ms is block rendering and SQL (`wpdb::_do_query` is the largest self-time at 9.4%); a worker cannot touch that.
- Memory is higher: cgroup memory after the run was 194–236 MB for the worker vs 82–140 for classic and FPM. That figure includes page cache and the pool sizes differ, so it is indicative only. Each worker thread holds its own booted WordPress and snapshot; the soak measured 267 MB process RSS for 8 threads.
- The load generator was not the bottleneck: ≤1.9% of a core against 38k rps (static) and 19.6k rps (trivial PHP) ceilings; WordPress cells were bounded by the container CPU cap (~75 rps ≈ 3 CPU / 40 ms).

It will not make WordPress dramatically faster. A 4–15% CPU reduction and 12–18% lower single-request latency (vs FPM and vs classic) on uncached block-theme pages is real and reproducible here; page caching or a persistent object cache gives far more. If the page is cached, the worker's saving shrinks toward the boot cost alone (~9 ms of a mostly-cached request, where it becomes a larger share), which is untested here.

## The cost of that win

1. An ~890-line file that knows WordPress internals, and copies three pieces of core logic (REST `die()` path, browser-sniff globals, `load_template` handling). The tripwire makes drift loud, not impossible.
2. A patched `uopz` build in the image.
3. A snapshot of 630 objects and 101 function statics, restored each request; the census tool is required to keep that honest.
4. Admin and login are excluded; operationally this is two request paths.

## Residual risk the moment a plugin is added

The inventory is complete for core + `ipsum`; it is **not** transferable. A plugin can:

- keep state in globals, static properties, function statics or singletons the snapshot did not see (the snapshot graph walks globals, hook callbacks and class statics, so most is reachable; closures' `use` vars and function statics in plugin code are the weakest spot);
- `define()` per-request constants or call `exit` (a restart, which costs a boot per request if it is common: e.g. any plugin that exits on a redirect or an AJAX handler);
- `require_once` a file with side effects (hooks added at first include are in the checkpoint only if loaded at boot; lazily included files add hooks the next request won't re-add);
- store the current user, locale or request data in a property the worker restores to boot-time values, or in one it does not know about;
- hold a connection or handle (Redis, curl, files) across requests;
- read `$_SERVER['SCRIPT_NAME']`/`PHP_SELF`-type values we spoof.

What bounds it today: the census (`tools/census.mjs`) can be run with any plugin set and reports exactly which globals, hooks, class statics and function statics are dirty and not restored; the isolation test has a negative-control mode; `WP_WORKER_MAX_REQUESTS` and memory recycling cap damage. None of that makes an arbitrary plugin safe.

## What would make it safe for plugins: a reset contract

Core-owned, Symfony-style (`kernel.reset` / `ResetInterface`):

1. `wp_register_reset( callable $reset, array $args = [] )`: plugins register one callback that returns state to its post-boot value. The worker calls them in registration order after its own restore. Core registers its own (replacing most of what `State::restore` does by reflection).
2. A header `Worker-Safe: yes` (or `add_theme_support`-style `add_plugin_support('worker')`); the worker boots only with an allowlist and fails closed (503) on an active plugin that has neither the header nor a verified census entry. Same fail-closed principle as the tripwire.
3. Request-scoped constants replaced by functions: `wp_is_rest_request()`, `wp_doing_ajax()`, `wp_doing_cron()` already exist for some; `REST_REQUEST` is the model for routing-defined pools, which is what this design uses, but the contract should make plugins use the functions.
4. `wp_exit()` instead of `exit` in core and a documented "throw `WpExit`" convention, so `exit` stops being a restart.
5. A published CI check: run `tools/census.mjs` with the plugin active; zero residual items is the pass criterion (the exact criterion used here for core).
6. Core fixes that remove the need for `uopz`: a resettable counter for `wp_unique_id()` and the media counter (a function static is invisible to everything), and `load_template` using a request-scoped include guard.

Items 1 and 5 together are what makes a plugin author's opt-in cheap and testable; 2 is what makes a site owner's mistake non-catastrophic. Fork-per-request (see design.md) is the alternative that needs no contract, at a lower speedup.

## Recommendation

- **Core-only, block theme, uncached traffic, ≥ a few hundred req/s per box:** worth running, gain is ~4–15% CPU. Not worth the maintenance if the site already has page caching.
- **With plugins:** do not enable it on arbitrary plugins. First land (1), (2) and (5) above in plugins you control; use `WP_WORKER_LAYERS` and the census in CI.
- **Next experiments, in value order:** (a) the same benchmark on Linux bare metal with FPM and FrankenPHP on the same ZTS/NTS build to remove the confound; (b) a persistent object cache and a page cache on top, to see how much of the 9 ms boot saving survives when render is not the bottleneck; (c) a 24 h soak under mixed traffic with periodic option changes; (d) one real plugin (WooCommerce or a forms plugin) through the census to see how long its dirty list is.
