# wp-worker

Can WordPress core run in a persistent FrankenPHP worker, with no core changes, and stay correct?

Yes, for core with the default block theme. It cuts CPU per uncached request by about 15–25% against classic FrankenPHP, and it passed every correctness check I wrote. It is not a big speedup, and it is not safe for arbitrary plugins.

The worker saves the WordPress boot, about 9 ms of a 28–48 ms request, and pays about 2 ms per request to reset state. Rendering and SQL are the other 37 ms, and a worker can't touch those.

| front page, nothing cached | classic FrankenPHP | nginx + PHP-FPM | worker |
|---|---|---|---|
| p50 at concurrency 1 | 47.7 ms | 44.8 ms | **39.4 ms** |
| CPU per request | 45.3 ms | 41.4 ms | **38.4 ms** |
| requests/s at concurrency 32 | 57.9 | 74.7 | **77.7** |

Measured in Docker Desktop on macOS, so read these as relative. The worker image also uses a patched `uopz` extension. Both are covered in [the design notes](docs/DESIGN.md).

## Docs

Start at the top and stop when you have enough.

1. [Verdict](docs/VERDICT.md): is it viable, what breaks with plugins, and a reset contract that would fix that.
2. [Design](docs/DESIGN.md): how the worker is built, why the other designs lost, and known limits.
3. [Running it](docs/RUNNING.md): bring up the stack and re-run every check.
4. [State inventory](docs/inventory.md): every piece of WordPress state that breaks when a process outlives a request.
5. [Results](docs/RESULTS.md): every gate and benchmark number, generated from `results/*.json`.
6. [Proposal](docs/PROPOSAL.md), [spec](docs/spec.md) and [phase 0 spike](docs/phase0-spike.md): the plan, the original brief, and the first experiments.

The worker itself is `worker/worker.php`. Scripts are in `tools/`.
