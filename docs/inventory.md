# Inventory: what breaks when WordPress outlives its request

**In short.** A naked worker (boot once, loop) leaves 157 pieces of state dirty after a request mix. This table lists them by kind: globals, constants, request input, identity, caches, control flow, resources. Each row says how the worker resets it and what proved it.

Method: (1) read core source (WordPress 7.2, `vendor/roots/wordpress-no-content`), (2) run a **naked worker** (boot once, loop, no resets) through a front + REST request mix with the census on (`node tools/census.mjs naked` → `results/census-naked.json`), (3) reconcile. Every row says where the state lives, whether it is request- or boot-scoped, how it is reset, and the evidence.

Census result for the naked worker: **157 distinct items changed** by the mix (95 new globals, 13 changed globals, 17 hook tables, 32 class statics, 15 function statics, **0 constants**). With all layers on, `node tools/census.mjs all` reports **0 residual items** after reset (exemptions below).

Scope tags: **R** = request-scoped (must be reset), **B** = boot-scoped (derived from code/config, safe to keep), **D** = boot-scoped but derived from the DB (can go stale: drift-checked), **P** = pool-scoped (constant per worker pool).

## Globals

| Item | Lives in | Scope | Reset | Evidence |
|---|---|---|---|---|
| Query-var globals (`$p $page $s $cat $paged $name $m $year …` ~70) and `$posts $post $authordata $id $currentday $currentmonth $pages $multipage $more $numpages $comment …` | `WP::register_globals()` `class-wp.php:661`, `setup_postdata` | R | Any global not present at the checkpoint is `unset` at request start | census naked: 95 `+global:` entries; each request adds them |
| `$wp` (`WP`) | `wp-settings.php` | **R + B mix**: request fields (`query_vars`, `request`, `matched_rule`) and boot data (`public_query_vars` extended by every `register_post_type`/`register_taxonomy`) | Props restored **in place**. *Recreating it is wrong*: `class-wp-post-type.php:733`, `class-wp-taxonomy.php:502` call `$wp->add_query_var()` at `init`, so `new WP()` silently drops post-type/taxonomy query vars | first implementation recreated it: `/seed-post-3/` came back 134 802 B vs 115 346 B classic; fixed, differential gate green |
| `$wp_query`, `$wp_the_query` | `wp-settings.php` | R | Props restored in place (same object, both globals) | census |
| `$wp_rewrite` | `wp-settings.php` | D (rules from option `rewrite_rules`) | Props restored; `rewrite_rules`, `permalink_structure`, `category_base`, `tag_base` are in the drift watch list | census (`~global:wp_rewrite`), `State::WATCH` |
| `$wp_filter` (WP_Hook per hook) | `plugin.php` | R (anything `add_action`'d during a request) + B | Pristine `clone` of every `WP_Hook` at the checkpoint, fresh clones per request | census: 17 hook tables dirtied (`wp_head`, `wp_footer`, `the_content`, `init`, …) |
| `$wp_actions`, `$wp_filters`, `$wp_current_filter` | `plugin.php` | R | Plain array globals restored from snapshot | census (`~global:wp_actions` etc.) |
| `$wp_styles` (`WP_Styles`) with 420 `_WP_Dependency` objects registered at `init` | `functions.wp-styles.php` | B + R (`extra`/`queue`/`done` mutate) | Object graph snapshot: every reachable object's props restored in place | census `~global:wp_styles`; soak: `styles.registered` constant at 420 |
| `$wp_scripts` | lazily created | R | Created per request (absent at checkpoint ⇒ unset) | census `+global:wp_scripts`; soak: `scripts.*` all constant |
| `WP_Interactivity_API` state (`$wp_interactivity`), `$wp_script_modules`, `$wp_textdomain_registry` | script-loader / interactivity | R | Graph restore | census `~global:wp_interactivity`, `~global:wp_script_modules` |
| `$pagenow`, `$is_chrome $is_safari $is_iphone $is_IE $is_apache $is_caddy …` | `vars.php:23`, UA sniff `vars.php:72` | R (user agent) | Mirrored in `Surface::browserGlobals()` per request (the file declares functions, so it cannot be included twice: first attempt fatalled `Cannot redeclare wp_is_mobile()`) | worker boot crash during development; tripwire hashes `vars.php` |
| `$timestart` | `timer_start()` `load.php:509` | R | `timer_start()` per request | census |
| `$wpdb` fields | `class-wpdb.php` | R | `flush()`, `num_queries`, `last_query`, `last_error`, `func_call`, `queries` reset explicitly | census exemption (explicit reset) |
| `$wp_object_cache` | `class-wp-object-cache.php` | R | `wp_cache_flush_runtime()` + hit/miss counters (`cache.php:280`) | census exemption (explicit reset) |
| `$wp_admin_bar`, `$show_admin_bar`, `$_wp_current_template_content`, `$_wp_current_template_id` | admin-bar / block templates | R | unset (not in checkpoint) | census |
| `$wp_did_header` | `wp-blog-header.php` | n/a | The worker calls `wp()` + `template-loader.php` directly instead of `wp-blog-header.php` | design |

## Constants

Constants cannot be undefined. Core defines these **per request**:

| Constant | Defined at | Class | Handling |
|---|---|---|---|
| `REST_REQUEST` | `rest-api.php:490` (inside `rest_api_loaded`) | P | REST pool defines it once, **after** `wp_loaded` (same ordering as a real request). `rest_api_loaded` is replaced in that pool (see control flow). Front pool never defines it |
| `WP_USE_THEMES` | `index.php:14` | P | defined once at boot (all front/REST requests go through `index.php` classically) |
| `WP_ADMIN` | `wp-admin/admin.php:15` | P | never in a worker: `/wp-admin/*` is routed to the classic (non-worker) path |
| `DOING_AJAX` | `wp-admin/admin-ajax.php:16` | P | classic path |
| `XMLRPC_REQUEST` | `xmlrpc.php:13` | P | classic path |
| `DOING_CRON` | `wp-cron.php:42` | P | classic path (and `DISABLE_WP_CRON` is set) |
| `WP_INSTALLING`, `IFRAME_REQUEST`, `DOING_AUTOSAVE`, `WP_IMPORTING`, `SHORTINIT` | admin/install scripts | P | classic path |

Evidence that nothing else leaks: census reports **0 new user constants** after front and REST requests.
Routing is the whole fix: constants become pool properties instead of request properties. (`@classic`/`@preview` matchers in `docker/Caddyfile.worker`; preview/customizer query args also go classic because they swap the request context.)

## Request input

| Item | Scope | Handling | Evidence |
|---|---|---|---|
| `$_GET $_POST $_COOKIE $_FILES`, `php://input` | R | FrankenPHP repopulates per `frankenphp_handle_request` | `docs/phase0-spike.md` |
| `$_SERVER` | R | Repopulated, **but** `SCRIPT_NAME`, `PHP_SELF`, `DOCUMENT_URI`, `SCRIPT_FILENAME` point at the worker script; overridden to the classic front-controller values (`/index.php`), measured from a classic request | `app/server-dump.php`; `Server::frontController` |
| `wp_fix_server_vars()` | `load.php:34`, called `wp-settings.php:76` | R | re-run per request |
| `wp_magic_quotes()` | `load.php:1290`, called `wp-settings.php:664`: slashes `$_GET/$_POST/$_COOKIE/$_SERVER` in place and rebuilds `$_REQUEST` | R | re-run per request (otherwise `$_REQUEST` is boot's empty array) |

## Identity

| Item | Scope | Handling | Evidence |
|---|---|---|---|
| `$current_user` (+ `$user_ID`, `$userdata`, `$user_login`, …) | R | Global set to `null` each request so `WP::init()` → `_wp_get_current_user()` (`user.php:3836`) re-runs `determine_current_user` from **this** request's cookies. `wp_set_current_user()` cannot be used for the reset: it returns early when the id matches (`pluggable.php:27-37`) and it would fire `set_current_user` | isolation gate A/B/C; negative control (layers off) fails: admin sees 404 on `/private-note/` because identity stuck on the first user |
| `kses_init`, `_wp_footnotes_kses_init`, `_show_post_preview` (init callbacks that read the user/`$_GET`) | R | Re-run each request (`State::REQUEST_INIT`) | source: `default-filters.php` |
| Nonces / auth cookies | R | Pure functions of user id, session token (from cookie) and time; no cache | isolation gate: cross-user nonce misuse returns non-200 |
| `WP_User` objects in object cache | R | cache flushed each request | n/a |

## Caches

| Item | Scope | Handling | Evidence |
|---|---|---|---|
| Object cache (incl. `alloptions`, `notoptions`, posts, terms, meta) | R (DB truth: other threads/admin write) | `wp_cache_flush_runtime()` each request; first `get_option` re-queries `alloptions` exactly as a classic request does | `class-wp-object-cache.php` `flush()` |
| Options WordPress copied into memory at boot | D | `watchHash()` over `active_plugins template stylesheet rewrite_rules permalink_structure category_base tag_base siteurl home WPLANG wp_user_roles db_version`; on change the worker answers `307` to the same URL and recycles | `State::WATCH`; see Residual risks |
| **Function `static` variables** (15 changed by the mix) | R / B | `uopz_set_static` back to checkpoint values (101 functions/methods hold statics). Userland PHP cannot write them. **Output-affecting:** `wp_unique_id` (`functions.php:8326`), `wp_increase_content_media_count` (`media.php:6455`, drives `loading="lazy"`), `print_emoji_detection_script`, `render_block_core_page_list`, `WP_Script_Modules::get_highest_fetchpriority`. Pure memos (`wptexturize`, `get_html_split_regex`, `wp_normalize_path`, `_get_block_templates_paths`, `wp_salt`) are reset too (correct, costs recomputation) | census `~fstatic:*` |
| **Class static properties** (32 changed) | R / B | All user-class statics restored to checkpoint values; objects held by them (registries, singletons) get props restored in place. Notable: `WP_Style_Engine_CSS_Rules_Store::$stores` (`…store.php:30`: **grows every render**, output bytes grew ~1.5 KB/request before the fix), `WP_Theme_JSON_Resolver::$core/$theme/$user/$merged/…` (`…resolver.php:52`), `WP_Block_Type_Registry::$instance`, `WP_Duotone`, `WP_Navigation_Block_Renderer::$seen_menu_names` | census `~static:*`; first run: every response grew by ~1.5 KB per request |
| `wp_metadata_lazyloader()` singleton (`meta.php:1307`) | R | graph restore | census |
| **`require_once` of output templates** | R | `load_template()` defaults to `require_once` (`template.php:882`). In a process that lives across requests `get_header()` / feeds produce **no output after the first request** (found by the differential gate: `/comments/feed/` returned 0 bytes from the 2nd request on). Fixed by forgetting the path in the include table inside the core action `wp_before_load_template` (`uopz_forget_include`, a 12-line C addition to uopz) | diff gate, `results/gate1-differential.json` |
| Lazily `require`d library files with top-level side effects | B | Not seen in the front/REST mix (17 lazily loaded files, all template/array returns). Would be wiped from the hook snapshot if they registered hooks. Watch item for the census in CI | census `new_files` |
| OPcache | B | same ini for all variants; `validate_timestamps=0` (deploy ⇒ restart) | `app/probe.php` per variant in `results/bench-main.json` |

## Hook counters

`$wp_actions`, `$wp_filters`, `did_action('init'|'wp_loaded')`: restored from snapshot each request. `init` and `wp_loaded` fire **once at boot** as an anonymous request; only the request/user-dependent init callbacks are replayed (`State::REQUEST_INIT`). Evidence: soak `did_init`, `did_wp_loaded` constant at 1 across 15 000 requests; hooks 431, callbacks 919, `filters_total` constant.

## Control flow

| Item | Where | Handling | Evidence |
|---|---|---|---|
| `wp_die()` | `functions.php:3906`; each handler `die()`s unless `args['exit']===false` | `wp_die*_handler` filters return a shim: call the original with `exit=false`, then throw `EndRequest` (an `Error`, so core `catch (Exception)` cannot swallow it) | diff: `/?feed=bogus`, REST errors |
| **Nested `wp_die`** | `dead_db()` (`functions.php:5717`) → `wp_die` → handler calls `get_option` → DB → `dead_db()` … | Re-entrancy guard. Without it, the DB-outage test recursed ~600 frames and crashed the worker (found by the failure gate) | `results/gate4-failure-recovery.json` |
| `wp_redirect()` + caller `exit` | `pluggable.php` tail | filter `x_redirect_by` (fires just before `header("Location…")`) emits `X-Redirect-By`/`Location` and throws | diff: canonical redirects `/seed-post-3`, `?author=2`, `?cat=1` |
| HEAD | `template-loader.php:36` `exit` | filter `exit_on_http_head` throws | diff: HEAD cases |
| REST `die()` | `rest-api.php:503` | REST pool unhooks `rest_api_loaded` and runs an 8-line equivalent that throws. **Duplicated core logic**, guarded by the tripwire | diff: 17 REST cases |
| Any other `exit`/`die` (e.g. sitemaps) | many | Not intercepted. FrankenPHP finishes the response and **restarts the worker script** (verified, `docs/phase0-spike.md`): correct, costs one boot | diff includes `/wp-sitemap.xml`; isolation gate B |
| `register_shutdown_function('shutdown_action_hook')` | `wp-settings.php:166` | would only run when the worker dies; `shutdown_action_hook()` is called explicitly per request and output buffers flushed to the baseline level (`wp_ob_end_flush_all`, `functions.php:5689`) | diff |
| `wp_register_fatal_error_handler` shutdown handler | `wp-settings.php:69`, `error-protection.php:95` | runs only if the worker itself dies | n/a |
| Output buffering, `header()`, `http_response_code()` | SAPI | FrankenPHP resets headers/status per request; `ob` levels flushed to base in `finally` | diff compares status + header allow-list |
| Uncaught `Throwable` | n/a | logged, 500, worker recycled | `Runtime::handle` |

## Resources

| Item | Handling | Evidence |
|---|---|---|
| mysqli connection | kept across requests. `wpdb::query` already reconnects on errno 2006 (`class-wpdb.php:2311`), which covers `KILL` and idle timeouts | failure gate: kill-between-requests, idle `wait_timeout`, kill-during-burst all 100% 200 |
| `$wpdb->ready` | **sticks `false` after one failed connect** and a classic process just dies, so core never needed to undo it. `dbReady()` re-checks at request start (1 retry, bounded latency) and answers `503 Retry-After: 1` | failure gate: outage |
| DB unreachable at (re)boot | `Preflight`: worker serves `503` until the DB answers, then restarts clean (otherwise FrankenPHP crash-loops with backoff and clients hang until their timeout) | failure gate: 9×503, then 200 ≈3 s after DB start |
| file handles, curl handles | none held across requests by core (no persistent `curl_init` handle in `WP_Http`, no long-lived fopen) | read |
| Memory | `gc_collect_cycles()` per request; worker recycles above 160 MB or `WP_WORKER_MAX_REQUESTS` | soak |

## Census exemptions (declared, not hidden)

`wpdb` and `$wp_object_cache` are reset by explicit calls, `current_user` is set to `null` on purpose, `$timestart` is re-armed on purpose. They are excluded from the fingerprint comparison; everything else must be byte-identical to the checkpoint after reset.

## Plugin state (found with WooCommerce 11.4.1)

The core-only inventory is complete for core and `ipsum`. These are the extra kinds of state a plugin added. The first four are handled generically. The last two need a per-plugin profile.

| kind | example | scope | how it is reset | evidence |
|---|---|---|---|---|
| Static properties of classes loaded after the checkpoint | WooCommerce Blocks' Interactivity state | R | reset to `getDefaultProperties()` after each request; or preload the classmap so the snapshot sees them | product page 154,541 bytes on every request |
| Objects held only in function or method statics | `StoreApi::container` | R | walked into the object graph | census residual 0 |
| Method statics of late-loaded classes | `CallbackUtil::get_hook_callback_signatures` | B (a cache) | not resettable without preload; counted and reported | census, no-preload run |
| Per-request constants | `DONOTCACHEPAGE`, `DONOTCACHEOBJECT`, `DONOTCACHEDB` | R | allowlist, or recycle on any other | census |
| Identity baked into registered scripts | REST nonce, `userId`, user locale in `WP_Scripts`; Store API nonce and timestamp | R | rebuilt per logged-in request (core), profile (plugin) | differential, per-user nonce check |
| Request objects built in `init` | `WC()->session`, `customer`, `cart` | R | profile: unhook the stale objects, null them, call `wc_load_cart()` | cart oracle |
| Hooks registered at `init` conditional on the user | WC Admin features for `manage_woocommerce` | R | profile: catch-up call | `tools/hook-diff.mjs` |
