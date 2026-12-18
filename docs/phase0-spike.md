# Phase 0 spike: FrankenPHP 1.14.2 worker semantics (observed, not assumed)

Harness: `tmp/spike/w.php` (`frankenphp_handle_request` loop), PHP 8.4.29 ZTS, one worker thread.

| Probe | Observed |
|---|---|
| `exit` / `die` inside handler | Request completes normally (output flushed, HTTP 200). **Worker script restarts** (fresh boot, counter back to 1). Safe, but costs a full boot. |
| Uncaught exception in handler | Fatal error text goes to the client; **worker keeps running with its state** (counter continued). |
| `$_GET`, `$_POST`, `$_COOKIE`, `php://input` | Repopulated per request. |
| `define()` | Persists across requests (second `define` → warning). Constants cannot be per-request. |
| `worker { match }` | Only valid inside `php_server { }`, not in the global `frankenphp { }` block. A worker without `match` only serves requests that resolve to its own file. |
