# Running it

**In short.** Four commands bring up three copies of the site. One script per check writes its result to `results/`.

You need Docker, Node 22 or newer, and PHP with Composer on the host (only to download WordPress).

## Start the stack

```sh
composer install
node tools/lab.mjs build
node tools/lab.mjs up
node tools/lab.mjs init
```

Send `Host: wp.test` with each request.

| port | server |
|---|---|
| 8081 | classic FrankenPHP |
| 8082 | worker |
| 8083 | nginx + PHP-FPM |

## Run the checks

```sh
node tools/diff.mjs        # worker output matches classic output
node tools/isolation.mjs   # no user, nonce or content leaks between requests
node tools/soak.mjs        # 12,000 requests, no growth
node tools/failure.mjs     # database kills and outages
node tools/bench.mjs       # benchmark, about 25 minutes
node tools/report.mjs      # rebuild docs/results.md from results/
```

Run `node tools/isolation.mjs --layers=naked` to see the isolation test fail against a worker with no resets.

## Other commands

```sh
node tools/lab.mjs probe       # confirm OPcache is on in every variant
node tools/lab.mjs tripwire    # re-fingerprint core after reviewing a WordPress upgrade
node tools/census.mjs all      # list state left dirty after reset (0 expected)
node tools/profile.mjs         # sampling profile of the worker
```

```sh
node tools/mutation.mjs        # disable one reset step at a time; every gate must notice (~12 min)
node tools/diff.mjs --strict   # compare ids, dates and ver= strings exactly on worker-served steps
node tools/diff.mjs --workers=4        # differential with 4 worker threads per pool
node tools/isolation.mjs --workers=4 --conc=32 --cn=3000
node tools/bench.mjs --threads=3 --conc=32 --endpoints=front --runs=5   # thread-count control
node tools/uopz-overhead.mjs   # cost of having the light uopz build loaded
```

`WP_WORKER_LAYERS` selects which reset layers run. `WP_WORKER_TRIPWIRE=off` disables the boot check. `WP_WORKER_MUTATE=hooks,globals,graph,cstatics,fstatics,identity,cache` disables restore steps (test only).
