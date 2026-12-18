# wp-worker

Can WordPress core run in a persistent FrankenPHP worker, with no core changes, and stay correct?

Yes, for core with the default block theme, and for WooCommerce with a 50-line profile. It cuts CPU per uncached request by about 5–20%, depending on the baseline (classic FrankenPHP or nginx + PHP-FPM) and the day, and throughput ties FPM at saturation. WooCommerce shop and product pages use 12–15% less CPU than classic FrankenPHP. It passed every correctness check I wrote, but an independent review found gaps in those checks ([review](docs/review.md)). It is not a big speedup, and each plugin needs its own testing before it is safe ([verdict](docs/verdict.md)).

A worker removes the WordPress boot from every request and pays a small reset cost instead. It can't speed up the rest: the main query, theme and block rendering, and the SQL behind them take the same time either way. The first chart shows where one request's time goes.

<!-- charts:start -->
```text
One front-page request, in ms (classic: Phase 0 profile; worker: stats timers; both warm)

  classic ▒▒▒▒▒▒▒▒▒░░███████████████████████████████████████ 48.5
  worker  ▓▓░░███████████████████████████████████████ 41.1

  ▒ boot WordPress to wp_loaded      9 ms   worker pays it once, at start     <- saved
  ▓ reset state between requests   2.1 ms   only the worker pays this         <- added
  ░ parse request + main query     1.8 ms   same SQL either way              <- unchanged
  █ render theme and blocks       37.7 ms   same PHP and SQL either way       <- unchanged

Front page, p50 latency at concurrency 1 (lower is better)

  classic   ██████████████████████████████████ 45.4 ms
  nginx+fpm ██████████████████████████████████ 45.6 ms
  worker    █████████████████████████████ 39.5 ms

Front page, CPU per request (lower is better)

  classic   █████████████████████████████████ 43.2 ms
  nginx+fpm ██████████████████████████████████ 45 ms
  worker    ██████████████████████████████ 39.4 ms

Front page, throughput at concurrency 32 (higher is better)

  classic   ████████████████████████████████ 65.8 req/s
  nginx+fpm █████████████████████████████████ 69.5 req/s
  worker    ██████████████████████████████████ 70.7 req/s

REST read, throughput at concurrency 32 (higher is better)

  classic   █████████████████████████████ 105.1 req/s
  nginx+fpm ██████████████████████████████████ 121.7 req/s
  worker    █████████████████████████████████ 117.4 req/s

Where one worker front-page request goes

  template render  ██████████████████████████████████ 37.4 ms
  wp() parse+query █ 1.6 ms
  state restore    █ 1 ms
  prime + guards   █ 0.7 ms
  other            █ 0.3 ms
```
<!-- charts:end -->

Measured in Docker Desktop on macOS, so read these as relative. The worker image also uses a patched `uopz` extension. Both are covered in [the design notes](docs/design.md).

## Docs

Start at the top and stop when you have enough.

1. [Verdict](docs/verdict.md): is it viable, what breaks with plugins, and a reset contract that would fix that.
2. [Design](docs/design.md): how the worker is built, why the other designs lost, and known limits.
3. [Running it](docs/running.md): bring up the stack and re-run every check.
4. [State inventory](docs/inventory.md): every piece of WordPress state that breaks when a process outlives a request.
5. [Results](docs/results.md): every gate and benchmark number, generated from `results/*.json`.
6. [Review](docs/review.md): an independent critique of the results and method, and what changed because of it.
7. [Proposal](docs/proposal.md), [spec](docs/spec.md) and [phase 0 spike](docs/phase0-spike.md): the plan, the original brief, and the first experiments.

The worker itself is `worker/worker.php`. Scripts are in `tools/`.
