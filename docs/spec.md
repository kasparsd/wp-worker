# Task: run WordPress core in a persistent worker (Octane-style) with minimal or no core changes

## Goal

Make WordPress core serve many requests from one long-lived PHP process, so that the cost of loading core (`wp-settings.php`, hook registration, options load, theme setup) is paid once instead of on every request. Scope is **core only, default theme, no plugins**. Find the smallest, most agnostic mechanism that does this correctly, then measure it.

Use FrankenPHP worker mode (`frankenphp_handle_request`) as the runtime. You may go beyond a plain PHP-level wrapper.

## Why this is hard (verify these, don't assume them)

WordPress assumes the process dies after each request. Build an explicit inventory of everything that breaks that assumption, from reading core source (not from memory). At minimum check:

- **Globals:** `$wp`, `$wp_query`, `$wp_the_query`, `$post`, `$wp_rewrite`, `$wp_filter`, `$wp_actions`, `$wp_current_filter`, `$wp_scripts`, `$wp_styles`, `$wpdb` (last query, last error, connection timeout), `$current_user`, `$wp_object_cache`, `$wp_did_header`, template globals.
- **Constants:** anything `define()`d per request (`DOING_AJAX`, `REST_REQUEST`, `WP_ADMIN`, `WP_USE_THEMES`, `SHORTINIT` and so on). Constants can't be redefined, so find out which ones core sets per request.
- **Request input:** `$_GET`, `$_POST`, `$_COOKIE`, `$_SERVER`, `$_FILES`, php://input, and whether FrankenPHP repopulates them.
- **Identity:** the current user, auth cookies, nonces, `determine_current_user`, so one request can never see another's user.
- **Caches:** the non-persistent object cache (`wp_cache_flush_runtime`), options autoload cache, `static` variables inside core functions, memoized results.
- **Hook counters:** `did_action()` and `did_filter()` values, `once`-style hooks, `init` and `wp_loaded` having already fired.
- **Control flow:** `wp_die()`, `wp_redirect()` followed by `exit`, `die`, `register_shutdown_function`, output buffering, `headers_sent`, `header()`/`http_response_code()` state.
- **Resources:** DB connection staleness (`mysqli` ping and reconnect), file handles, curl handles.

Produce this inventory as a table (item, where it lives, request-scoped or boot-scoped, how to reset it) before writing any solution.

## Approaches to try, in order of preference

Try them in this order and stop at the first that passes the correctness gate. Document why you abandoned each earlier one.

1. **Single-file injection, no core edits.** One file (an `auto_prepend_file`, a `worker.php` entrypoint, or a must-use drop-in) that loads WordPress up to a chosen checkpoint once, then per request: reset the request-scoped state from your inventory, re-run only the request-handling phase (`$wp->main()` / `wp()` / template loading), and tear down. Look for the latest safe checkpoint in `wp-settings.php`. For example, boot through `wp_loaded` once and re-enter at request parsing.
2. **Snapshot and restore of the global symbol table.** After boot, capture `$GLOBALS`. Arrays copy cheaply, objects need cloning. After each request, diff and restore, and reset anything the snapshot can't express (statics, constants, hook counters). Evaluate cost per request versus the boot you're saving.
3. **Runtime-level support (novel).** Consider changes below the PHP layer if the PHP layer can't do it cleanly:
   - FrankenPHP/Go side: per-request hooks, a safer `exit` handling, resetting request superglobals, optional per-request "scope" reset.
   - PHP extension or `uopz`/`runkit`-style interception to neutralize `define()`, `exit` or static-variable persistence.
   - Fork-per-request from a pre-booted parent (copy-on-write isolation, like a prefork server). This gives strong isolation for free, so measure it as an alternative design, not only as a fallback.
4. **Minimal core patch.** Only if the above fail. Keep it as a small patch to core (ideally a handful of lines, no plugin API changes). Justify each line.

## Constraints

- Latest stable WordPress, default block theme, zero plugins. No persistent object cache plugin.
- Keep WordPress core files unmodified unless you reach approach 4.
- Pin versions (PHP, FrankenPHP, WordPress, DB). Use Docker, and use MariaDB or MySQL (not SQLite) so connection handling is real.
- OPcache enabled with the same settings for baseline and worker. Verify that it is really on, and don't assume it.
- Never report a number that no run produced.

## Correctness gate (must pass before any benchmark counts)

1. **Differential test:** replay the same request sequence against classic FrankenPHP (no worker) and your worker. Responses must match byte-for-byte after normalizing nonces, timestamps and cache-busting query strings. Cover: front page, single post, archive, search, 404, paginated, REST (`/wp-json/`), `wp-login.php`, an admin page, a redirect, a POST.
2. **Isolation test:** interleave requests from two different users (logged out, subscriber, admin) and assert that no request ever sees another's identity, cookies, nonces, queries or enqueued scripts. Include a request that ends in `wp_die()` or `exit`, then verify the next request is clean.
3. **Soak test:** at least 10,000 requests. Memory must be flat after warmup (report the slope). Hook counts, `$wp_filter` size and enqueue lists must not grow.
4. **Failure recovery:** kill the DB connection mid-run, then verify the worker reconnects or restarts cleanly.

## Measurement

Cases: classic FrankenPHP, classic nginx + PHP-FPM, and your worker. All with OPcache on. Measure requests/s, p50/p95/p99, CPU per request and memory at concurrency 1, 32 and 128, for a cached-nothing front page and one REST read. Report median of at least 3 runs with ranges, note whether the load generator is the bottleneck, and break down where the remaining per-request time goes (profile it).

## Deliverables

1. The inventory table, the chosen design and a short rationale for each rejected design.
2. The smallest working implementation (ideally a single file, plus config).
3. The correctness-gate results, including any failures you couldn't fix.
4. The benchmark report with caveats.
5. An honest verdict: is this viable for core-only, what is the residual risk (what would break the moment a plugin is added), and what would make it safe for plugins (for example a reset contract like `kernel.reset`).

If a design can't pass the isolation test, say so and stop. A fast worker that leaks users across requests is a failure, not a result.
