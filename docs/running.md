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

`WP_WORKER_LAYERS` selects which reset layers run. `WP_WORKER_TRIPWIRE=off` disables the boot check.
