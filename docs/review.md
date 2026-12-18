# Independent review

**In short.** A separate reviewer re-derived the numbers and attacked the method. The arithmetic held. Three things did not: the headline gain was measured against the weakest baseline, the isolation test never ran more than one worker thread, and some of my figures weren't saved to any results file. I fixed what could be fixed and ran the extra tests. Numbers are in [results.md](results.md#follow-ups-from-the-independent-review).

## What the review found, and what happened

| finding | status | what changed |
|---|---|---|
| Headline "15–25% CPU" compares against the weakest baseline | **Confirmed, corrected** | Headline is now 10–15% vs classic FrankenPHP and 4–8% vs nginx + FPM. Throughput ties FPM at saturation (ranges overlap). |
| Classic's CPU per request rose from 45 to 54 ms at concurrency 32 | **Explained** | Thread contention: 8 threads on a 3-CPU quota. At 3 threads classic is 44.3 ms. The thread-count control (5 runs) puts the worker 11% below classic and 4% below FPM. |
| `uopz` overhead figures were not in any results file | **Fixed** | `tools/uopz-overhead.mjs` records it: −3.9% and +1.2% on two pages, which is noise. The stock-`uopz` figure (about 2×) is still an unrecorded development observation and is labelled as such in [design.md](design.md). |
| Soak: I led with the favourable slope | **Corrected** | Verdict reports both (56 and 19.5 kB per 1000 requests) and says 12,000 requests is about 1,500 per thread and never reached the recycle limit. |
| Memory figure included page cache | **Caveated** | Marked indicative; process RSS from the soak (267 MB for 8 threads) added. |
| Isolation test used one worker thread | **Fixed** | Isolation and differential re-run at 4 threads per pool: 0 failures (3,600 isolation requests, 273/273 identical). |
| Negative controls only caught gross breakage | **Fixed** | Mutation test: each reset step disabled one at a time (`WP_WORKER_MUTATE`). All 7 were detected, the control passed. Examples of what broke: disabling function statics drifts `wp_unique_id` block ids; disabling class statics turns "Primary" into "Primary 3". Disabling the object-cache flush is caught by isolation only, not by the differential test. |
| Normalisation rules could mask a leak | **Narrowed** | Date rule now only covers the current year, so seeded 2024 dates are compared exactly. New `--strict` mode also compares comment ids, `ver=` strings and created-row ids exactly on worker-served steps: 273/273 identical. |
| FPM output is not byte-identical | **Recorded, not resolved** | Every front page from nginx + FPM is 45 bytes longer (one `dns-prefetch` link). Differential vs FPM: 98/182 identical. Cost impact is negligible; the cause is not investigated. |
| "Render cannot be sped up" is too absolute | **Corrected** | Theme work derived per request (theme.json, block template lookup) is roughly 3–5 ms of a 36 ms sampled request; the profile entries overlap so they can't be summed. A drift-guarded cache could recover part of it. Untested. |
| Restore failures are silent | **Made visible** | Failed static writes and skipped readonly properties are counted in `/__wpw/stats` (`restore_errors`, `restore_skipped`). They still do not recycle the worker. |

## Still open

- **Closures.** The snapshot and census do not look inside closures, closure `static` variables, or internal containers (`ArrayObject`, `SplObjectStorage`, `WeakMap`). "0 residual" is blind to those, and plugins use closures heavily.
- **Same-build comparison.** FrankenPHP ships ZTS only and FPM on this image is NTS. The 3-thread control removes the thread-count confound, not the ZTS/NTS one.
- **Variant order.** Benchmarks run classic, then FPM, then worker, never interleaved.
- **Soak coverage.** No POSTs, option changes, body comparison or recycle in the soak mix.
- **Drift 307.** Clients that don't follow redirects lose a request after each theme, permalink or plugin change. `sidebars_widgets` and similar options held in globals are not on the watch list.
- **`EndRequest extends \Error`.** A plugin with `catch (\Throwable)` around `wp_die` or `wp_redirect` would swallow the unwind.
- **Single host.** Only `wp.test` over HTTP was exercised.
- **Not tried:** a cached-page scenario, a persistent object cache, `opcache.preload`, JIT, pinned CPU sets, HTTP/2.
