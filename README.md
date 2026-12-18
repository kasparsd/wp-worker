# wp-worker

Can WordPress core run in a persistent FrankenPHP worker, with no core changes, and stay correct?

Yes, for core with the default block theme. It cuts CPU per uncached request by about 15–25% against classic FrankenPHP, and it passed every correctness check I wrote. It is not a big speedup, and it is not safe for arbitrary plugins.

## The numbers

Front page, nothing cached, block theme:

| | classic FrankenPHP | nginx + PHP-FPM | worker |
|---|---|---|---|
| p50 at concurrency 1 | 47.7 ms | 44.8 ms | **39.4 ms** |
| CPU per request | 45.3 ms | 41.4 ms | **38.4 ms** |
| requests/s at concurrency 32 | 57.9 | 74.7 | **77.7** |

The worker saves the WordPress boot, about 9 ms of a 28–48 ms request, and pays about 2 ms per request to reset state. Rendering and SQL are the other 37 ms, and a worker can't touch those.

These ran in Docker Desktop on macOS, so treat them as relative, not absolute. [Caveats](#caveats).

## What's in the repo

- `worker/worker.php` is the whole idea: boot WordPress once, then restore it to a clean state after every request.
- `tools/` holds the Node scripts that build the stack, run the tests and benchmarks, and write the report.
- `docs/` holds the findings.

## Run it

You need Docker, Node 22 or newer, and PHP with Composer on the host (only to download WordPress).

```sh
composer install
node tools/lab.mjs build
node tools/lab.mjs up
node tools/lab.mjs init
```

Three copies of the site then listen on `localhost`. Send `Host: wp.test` with each request.

| port | server |
|---|---|
| 8081 | classic FrankenPHP |
| 8082 | worker |
| 8083 | nginx + PHP-FPM |

## Check it yourself

Each script writes its result to `results/`.

```sh
node tools/diff.mjs        # worker output matches classic output
node tools/isolation.mjs   # no user, nonce or content leaks between requests
node tools/soak.mjs        # 12,000 requests, no growth
node tools/failure.mjs     # database kills and outages
node tools/bench.mjs       # benchmark, about 25 minutes
node tools/report.mjs      # rebuild docs/RESULTS.md from results/
```

Run `node tools/isolation.mjs --layers=naked` to see the same test fail against a worker with no resets.

## Read more

Start at the top and stop when you have enough.

1. [docs/VERDICT.md](docs/VERDICT.md): is it viable, what breaks with plugins, and a reset contract that would fix that.
2. [docs/DESIGN.md](docs/DESIGN.md): how the worker is built, and why the other designs lost.
3. [docs/inventory.md](docs/inventory.md): every piece of WordPress state that breaks when a process outlives a request.
4. [docs/RESULTS.md](docs/RESULTS.md): every gate and benchmark number, generated from `results/*.json`.
5. [PROPOSAL.md](PROPOSAL.md) and [spec.md](spec.md): the plan and the original brief.

## Caveats

- The benchmarks ran on a Docker Desktop VM with each app container capped at 3 CPUs, 3 runs of 15 s per cell.
- FrankenPHP is thread-safe PHP and PHP-FPM is not. I couldn't separate that from the comparison.
- The worker image uses a patched build of the `uopz` extension. Stock `uopz` doesn't build on PHP 8.4 and doubled request time when it did. Details in [docs/DESIGN.md](docs/DESIGN.md).
- Admin, login, cron and previews are not served by the worker.
- Tested with WordPress 7.2, PHP 8.4, MariaDB 11.4, no plugins.
