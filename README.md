# wp-worker

Can WordPress core run in a persistent FrankenPHP worker, with no core changes, and stay correct?

Yes, for core with the default block theme. It cuts CPU per uncached request by about 15–25% against classic FrankenPHP, and it passed every correctness check I wrote. It is not a big speedup, and it is not safe for arbitrary plugins.

The worker saves the WordPress boot, about 9 ms of a 28–48 ms request, and pays about 2 ms per request to reset state. Rendering and SQL are the other 37 ms, and a worker can't touch those.

<!-- charts:start -->
```text
Front page, p50 latency at concurrency 1 (lower is better)

  classic   ██████████████████████████████████ 47.7 ms
  nginx+fpm ████████████████████████████████ 44.8 ms
  worker    ████████████████████████████ 39.4 ms

Front page, CPU per request (lower is better)

  classic   ██████████████████████████████████ 45.3 ms
  nginx+fpm ███████████████████████████████ 41.4 ms
  worker    █████████████████████████████ 38.4 ms

Front page, throughput at concurrency 32 (higher is better)

  classic   █████████████████████████ 57.9 req/s
  nginx+fpm █████████████████████████████████ 74.7 req/s
  worker    ██████████████████████████████████ 77.7 req/s

REST read, throughput at concurrency 32 (higher is better)

  classic   ██████████████████████████████ 115.5 req/s
  nginx+fpm ██████████████████████████████████ 129.9 req/s
  worker    ██████████████████████████████████ 128.6 req/s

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
6. [Proposal](docs/proposal.md), [spec](docs/spec.md) and [phase 0 spike](docs/phase0-spike.md): the plan, the original brief, and the first experiments.

The worker itself is `worker/worker.php`. Scripts are in `tools/`.
