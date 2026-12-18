<?php
/**
 * WordPress persistent worker for FrankenPHP. Single file, no core edits.
 *
 * Boot WordPress once (through `wp_loaded`, as an anonymous GET /), then for every request:
 *   L2 request surface  -> repopulate what WordPress derived from $_SERVER/$_GET/... at boot
 *   L4 state restore    -> put globals, hooks, statics, caches and identity back to the boot checkpoint
 *   L5 guards           -> drift check against the DB, recycle on any doubt
 *   L3 control flow     -> turn wp_die()/wp_redirect()+exit/REST die() into a clean end-of-request
 *
 * Layers are opt-in via WP_WORKER_LAYERS (all | naked | csv of l2,l3,l4,l5) so each can be measured alone.
 * WP_WORKER_CENSUS=1 adds a test-only state census (what did a request dirty, what did reset miss).
 *
 * Pool (WP_WORKER_POOL=front|rest) decides which per-request constants are defined once at boot.
 */

declare(strict_types=1);

namespace WpWorker;

/** Thrown to end the current request without `exit` (which would restart the whole worker). */
final class EndRequest extends \Error {}

final class Cfg {
	public static string $pool = 'front';
	public static array $layers = [];
	/** TEST ONLY (WP_WORKER_MUTATE=hooks,globals,graph,cstatics,fstatics,identity,cache): disable one restore step, so the gates can be shown to fail. */
	public static array $mutate = [];
	public static function mutated( string $step ): bool {
		return isset( self::$mutate[ $step ] );
	}
	public static int $maxRequests = 0;
	public static int $memLimitBytes = 0;
	/** 'recycle': a request that leaves a new user constant behind (not on the allowlist) ends this worker, since constants cannot be undefined. */
	public static string $constPolicy = 'recycle';
	/** Benign write-once flags: only ever defined as true, and only make a later request LESS cached, never more. */
	public static array $constAllow = [];
	public static bool $census = false;
	public static bool $debug = false;
	public static bool $stats = false;
	public static bool $profile = false;
	public static string $abspath = '/app/public/';

	public static function env( string $k, ?string $default = null ): ?string {
		$v = $_SERVER[ $k ] ?? getenv( $k );
		return ( false === $v || null === $v || '' === $v ) ? $default : (string) $v;
	}

	public static function on( string $layer ): bool {
		return isset( self::$layers[ $layer ] );
	}

	public static function load(): void {
		self::$pool        = self::env( 'WP_WORKER_POOL', 'front' );
		self::$maxRequests = (int) self::env( 'WP_WORKER_MAX_REQUESTS', '0' );
		self::$memLimitBytes = (int) self::env( 'WP_WORKER_MEM_LIMIT_MB', '160' ) * 1048576;
		self::$constPolicy   = self::env( 'WP_WORKER_CONST_POLICY', 'recycle' );
		self::$constAllow    = array_filter( explode( ',', self::env( 'WP_WORKER_CONST_ALLOW', 'COMMENTS_TEMPLATE,DONOTCACHEPAGE,DONOTCACHEOBJECT,DONOTCACHEDB,FS_CHMOD_DIR,FS_CHMOD_FILE' ) ) );
		self::$census      = '1' === self::env( 'WP_WORKER_CENSUS', '0' );
		self::$debug       = '1' === self::env( 'WP_WORKER_DEBUG', '0' );
		self::$stats       = '1' === self::env( 'WP_WORKER_STATS', '0' );
		self::$profile     = '1' === self::env( 'WP_WORKER_PROFILE', '0' ) && class_exists( 'ExcimerProfiler' );
		$l = self::env( 'WP_WORKER_LAYERS', 'all' );
		$set = 'all' === $l ? [ 'l2', 'l3', 'l4', 'l5' ] : ( 'naked' === $l ? [] : array_map( 'trim', explode( ',', $l ) ) );
		self::$layers = array_fill_keys( $set, true );
		self::$mutate = array_fill_keys( array_filter( explode( ',', self::env( 'WP_WORKER_MUTATE', '' ) ) ), true );
	}
}

/** The request-shaped $_SERVER every classic request sees for WordPress (front controller = /index.php). */
final class Server {
	public static function frontController( array $s ): array {
		$s['SCRIPT_NAME']     = '/index.php';
		$s['PHP_SELF']        = '/index.php';
		$s['DOCUMENT_URI']    = '/index.php';
		$s['SCRIPT_FILENAME'] = Cfg::$abspath . 'index.php';
		$s['PATH_INFO']       = '';
		$s['SERVER_SOFTWARE'] = $s['SERVER_SOFTWARE'] ?? 'FrankenPHP';
		unset( $s['PATH_TRANSLATED'] );
		return $s;
	}
}

/** L3: end-of-request without exit. */
final class Flow {
	public static int $dieDepth = 0;

	public static function install(): void {
		// wp_die(): each handler honours args['exit'] = false, then we unwind.
		foreach ( [ 'wp_die_handler' => '_default_wp_die_handler', 'wp_die_ajax_handler' => '_ajax_wp_die_handler', 'wp_die_json_handler' => '_json_wp_die_handler',
			'wp_die_jsonp_handler' => '_jsonp_wp_die_handler', 'wp_die_xmlrpc_handler' => '_xmlrpc_wp_die_handler', 'wp_die_xml_handler' => '_xml_wp_die_handler' ] as $filter => $orig ) {
			add_filter( $filter, static fn() => static function ( $message, $title = '', $args = [] ) use ( $orig ) {
				// A wp_die() raised while rendering a wp_die() page (e.g. dead_db() -> get_option() -> dead_db()) would
				// recurse forever with exit=false. Classic ends in the inner die(); we unwind instead.
				if ( self::$dieDepth > 0 ) {
					Runtime::$recycle = true;
					throw new EndRequest( 'nested wp_die' );
				}
				$args = is_array( $args ) ? $args : (array) $args;
				$args['exit'] = false;
				++self::$dieDepth;
				try {
					$orig( $message, $title, $args );
				} finally {
					--self::$dieDepth;
				}
				throw new EndRequest( 'wp_die' );
			}, PHP_INT_MAX );
		}

		// wp_redirect(): the caller does `exit` right after. Emit the headers ourselves and unwind first.
		add_filter( 'x_redirect_by', static function ( $by, $status, $location ) {
			if ( is_string( $by ) ) {
				header( "X-Redirect-By: $by" );
			}
			header( "Location: $location", true, (int) $status );
			throw new EndRequest( 'redirect' );
		}, PHP_INT_MAX, 3 );

		// HEAD: template-loader exits early.
		add_filter( 'exit_on_http_head', static function ( $exit ) {
			if ( $exit ) {
				throw new EndRequest( 'head' );
			}
			return $exit;
		}, PHP_INT_MAX );

		// load_template() defaults to require_once: output-producing templates (feeds, get_header() in classic
		// themes, theme-compat) would render only on the first request of a long-lived process. Force plain require.
		if ( function_exists( 'uopz_forget_include' ) ) {
			// load_template() defaults to require_once: output-producing templates (feeds, get_header() in classic themes,
			// theme-compat) would render only on the first request of a long-lived process. The core action that fires right
			// before the require_once forgets the file, so the require_once includes it again. No function is replaced.
			add_action( 'wp_before_load_template', static function ( $file ) {
				\uopz_forget_include( (string) $file );
			}, -PHP_INT_MAX );
		}

		// REST: rest_api_loaded() ends with die(). Replace with an equivalent that unwinds (REST pool only).
		if ( 'rest' === Cfg::$pool ) {
			remove_action( 'parse_request', 'rest_api_loaded' );
			add_action( 'parse_request', static function () {
				if ( empty( $GLOBALS['wp']->query_vars['rest_route'] ) ) {
					return;
				}
				if ( isset( $GLOBALS['wp_rest_server'] ) && $GLOBALS['wp_rest_server'] instanceof \WP_REST_Server && $GLOBALS['wp_rest_server']->is_dispatching() ) {
					return;
				}
				if ( ! is_string( $GLOBALS['wp']->query_vars['rest_route'] ) ) {
					\wp_die( new \WP_Error( 'rest_path_invalid_type', __( 'The REST route parameter must be a string.' ), [ 'status' => 400 ] ) );
				}
				$server = \rest_get_server();
				$route  = \untrailingslashit( $GLOBALS['wp']->query_vars['rest_route'] );
				$server->serve_request( '' === $route ? '/' : $route );
				throw new EndRequest( 'rest' );
			} );
		}
	}
}

/** Writes properties back into objects of any visibility without Reflection overhead. */
final class Props {
	/** @var array<string,\Closure> */
	private static array $writers = [];

	/** Closure scoped to $scope that assigns $o->$name = $v. */
	private static function writer( ?string $scope ): \Closure {
		return self::$writers[ $scope ?? '' ] ??= \Closure::bind( static function ( object $o, string $n, mixed $v ): void {
			$o->$n = $v;
		}, null, $scope ?? \stdClass::class );
	}

	/** Restore props (as returned by get_mangled_object_vars) onto $o. Only writes what differs. */
	public static function restore( object $o, array $snap ): void {
		$now = get_mangled_object_vars( $o );
		foreach ( $snap as $k => $v ) {
			if ( array_key_exists( $k, $now ) && $now[ $k ] === $v ) {
				continue;
			}
			if ( "\0" === $k[0] ) {
				[ , $scope, $name ] = explode( "\0", $k, 3 );
				if ( '*' === $scope ) {
					$scope = $o::class;
				}
				try {
					self::writer( $scope )( $o, $name, $v );
				} catch ( \Error ) { // readonly / typed-uninitialised: leave
					++State::$restoreSkipped;
				}
			} else {
				try {
					self::writer( $o::class )( $o, $k, $v );
				} catch ( \Error ) {
					++State::$restoreSkipped;
				}
			}
		}
		foreach ( $now as $k => $_ ) { // dynamic/unset-able props that appeared during the request
			if ( ! array_key_exists( $k, $snap ) && "\0" !== $k[0] ) {
				try {
					unset( $o->$k );
				} catch ( \Error ) {
					++State::$restoreSkipped;
				}
			}
		}
	}
}

/** L4: checkpoint + restore. */
final class State {
	/** @var array<string,mixed> non-object globals at the checkpoint */
	private static array $globals = [];
	/** @var array<string,object> global objects (identity restored) */
	private static array $objects = [];
	/** @var array<int,array{0:object,1:array}> every object reachable from globals / statics / hook callbacks, with its props */
	private static array $graph = [];
	/** @var array<string,\WP_Hook> */
	private static array $hooks = [];
	/** @var list<array{0:string,1:string,2:mixed}> class static properties */
	private static array $statics = [];
	/** @var list<array{0:string|array,1:array}> function/method static variables at the checkpoint */
	private static array $fstatics = [];
	public static bool $haveUopz = false;
	/** Number of declared classes at the checkpoint: everything after this index was autoloaded during a request. */
	/** @var array<string,int> classes declared at the checkpoint */
	private static array $bootClasses = [];
	/** @var array<string,list<array{0:\ReflectionProperty,1:mixed}>> late-loaded class => static props and their declared defaults */
	private static array $late = [];
	/** Late-loaded functions/methods that hold `static` variables. Their initial values are unknowable after the fact, so they cannot be reset. */
	public static int $lateFstatics = 0;
	public static int $lateClasses = 0;
	/** Restore writes that threw. Expected 0; exposed in /__wpw/stats so a silent failure is visible. */
	public static int $errors = 0;
	/** Property writes skipped because the property is readonly/uninitialised (benign, but counted). */
	public static int $restoreSkipped = 0;
	public static int $graphObjects = 0;
	private const SKIP = [ 'GLOBALS', '_GET', '_POST', '_COOKIE', '_FILES', '_SERVER', '_REQUEST', '_ENV', '_SESSION', 'argv', 'argc', 'wp_filter' ];
	/** Rebuilt/reset by explicit code in restore(); never snapshotted as plain state. */
	private const MANUAL = [ 'wpdb', 'wp_object_cache', 'current_user', 'timestart' ];
	private const MAX_DEPTH = 8;
	/** Classes whose instances are not part of the graph (immutable value objects, handles, or reset elsewhere). */
	private static function skipClass( object $o ): bool {
		return $o instanceof \Closure || $o instanceof \UnitEnum || $o instanceof \mysqli || $o instanceof \mysqli_result || $o instanceof \WP_Hook
			|| $o instanceof \wpdb || $o instanceof \WP_Object_Cache || $o instanceof \DateTimeInterface || $o instanceof \DateTimeZone || $o instanceof \WP_User
			|| str_starts_with( $o::class, 'WpWorker\\' ) || ( new \ReflectionClass( $o ) )->isInternal();
	}
	/** Boot-time options that WordPress copied into memory: if they change in the DB, this worker is stale. */
	public const WATCH = [ 'active_plugins', 'template', 'stylesheet', 'rewrite_rules', 'permalink_structure', 'category_base', 'tag_base', 'siteurl', 'home', 'WPLANG', 'wp_user_roles', 'db_version' ];
	public static string $watchHash = '';
	/** init callbacks whose outcome depends on the request/user and so must be re-run each request. */
	public const REQUEST_INIT = [ 'kses_init', '_wp_footnotes_kses_init', '_show_post_preview' ];

	private static function managed( string $k ): bool {
		return in_array( $k, self::SKIP, true ) || in_array( $k, self::MANUAL, true ) || str_starts_with( $k, '__w' );
	}

	private static function walk( mixed $v, int $depth = 0 ): void {
		if ( $depth > self::MAX_DEPTH ) {
			return;
		}
		if ( is_array( $v ) ) {
			foreach ( $v as $x ) {
				if ( is_array( $x ) || is_object( $x ) ) {
					self::walk( $x, $depth + 1 );
				}
			}
			return;
		}
		if ( ! is_object( $v ) ) {
			return;
		}
		$id = spl_object_id( $v );
		if ( isset( self::$graph[ $id ] ) || self::skipClass( $v ) ) {
			return;
		}
		$props = get_mangled_object_vars( $v );
		self::$graph[ $id ] = [ $v, $props ];
		foreach ( $props as $x ) {
			if ( is_array( $x ) || is_object( $x ) ) {
				self::walk( $x, $depth + 1 );
			}
		}
	}

	public static function capture(): void {
		self::$watchHash = self::watchHash( self::$watchParts ); // first: it bumps filter counters, which must be part of the snapshot
		foreach ( $GLOBALS as $k => $v ) {
			if ( self::managed( $k ) ) {
				continue;
			}
			if ( is_object( $v ) ) {
				self::$objects[ $k ] = $v;
			} else {
				self::$globals[ $k ] = $v;
			}
			self::walk( $v );
		}
		foreach ( $GLOBALS['wp_filter'] as $name => $hook ) {
			self::$hooks[ $name ] = clone $hook;
			foreach ( $hook->callbacks as $cbs ) {
				foreach ( $cbs as $cb ) {
					self::walk( $cb['function'] );
				}
			}
		}
		foreach ( get_declared_classes() as $c ) {
			$rc = new \ReflectionClass( $c );
			if ( ! $rc->isUserDefined() || str_starts_with( $c, 'WpWorker\\' ) ) {
				continue;
			}
			foreach ( $rc->getProperties( \ReflectionProperty::IS_STATIC ) as $p ) {
				if ( $p->getDeclaringClass()->getName() !== $c || $p->isReadOnly() || ! $p->isInitialized() ) {
					continue;
				}
				$val = $p->getValue();
				self::$statics[] = [ $c, $p->getName(), $val ];
				self::walk( $val );
			}
		}
		self::$bootClasses = array_flip( get_declared_classes() ); // a SET: the order of get_declared_classes() is not append-only
		self::$graphObjects = count( self::$graph );
		self::$haveUopz = function_exists( 'uopz_set_static' );
		if ( self::$haveUopz ) {
			foreach ( get_defined_functions()['user'] as $f ) {
				if ( str_starts_with( $f, 'wpworker\\' ) ) {
					continue;
				}
				if ( $sv = ( new \ReflectionFunction( $f ) )->getStaticVariables() ) {
					self::$fstatics[] = [ $f, $sv ];
					self::walk( $sv ); // objects held only by a static variable (e.g. service containers) must be restored too
				}
			}
			foreach ( get_declared_classes() as $c ) {
				$rc = new \ReflectionClass( $c );
				if ( ! $rc->isUserDefined() || str_starts_with( $c, 'WpWorker\\' ) ) {
					continue;
				}
				foreach ( $rc->getMethods() as $m ) {
					if ( $m->getDeclaringClass()->getName() === $c && ! $m->isAbstract() && ( $sv = $m->getStaticVariables() ) ) {
						self::$fstatics[] = [ [ $c, $m->getName() ], $sv ];
						self::walk( $sv );
					}
				}
			}
		}
	}

	public static function staticCount(): int {
		return count( self::$fstatics );
	}

	/** @var array<string,string> per-option digests behind $watchHash, so a drift can say WHICH option changed */
	public static array $watchParts = [];

	public static function watchHash( ?array &$parts = null ): string {
		$all   = \wp_load_alloptions();
		$parts = [];
		foreach ( self::WATCH as $k ) {
			$parts[ $k ] = md5( serialize( $all[ $k ] ?? \get_option( $k, null ) ) );
		}
		return md5( serialize( $parts ) );
	}

	/** Put everything back to the checkpoint. Runs at the START of every request. */
	public static function restore(): void {
		// 1. hooks: fresh clones (callback arrays are values; callback objects are restored via the graph)
		if ( ! Cfg::mutated( 'hooks' ) ) {
			$hooks = [];
			foreach ( self::$hooks as $name => $h ) {
				$hooks[ $name ] = clone $h;
			}
			$GLOBALS['wp_filter'] = $hooks;
		}

		// 2. globals: drop anything created during the request, restore the rest
		foreach ( Cfg::mutated( 'globals' ) ? [] : array_keys( $GLOBALS ) as $k ) {
			if ( self::managed( $k ) || array_key_exists( $k, self::$globals ) || isset( self::$objects[ $k ] ) ) {
				continue;
			}
			unset( $GLOBALS[ $k ] );
		}
		foreach ( Cfg::mutated( 'globals' ) ? [] : self::$globals as $k => $v ) {
			$GLOBALS[ $k ] = $v;
		}
		foreach ( self::$objects as $k => $o ) {
			$GLOBALS[ $k ] = $o;
		}

		// 3. every object reachable from globals/statics/hooks: properties back in place (identity preserved)
		foreach ( Cfg::mutated( 'graph' ) ? [] : self::$graph as [ $o, $props ] ) {
			Props::restore( $o, $props );
		}

		// 4. class statics, function/method statics (counters, memo caches)
		foreach ( Cfg::mutated( 'cstatics' ) ? [] : self::$statics as [ $c, $n, $v ] ) {
			try {
				( new \ReflectionProperty( $c, $n ) )->setValue( $v );
			} catch ( \Throwable ) {
				++self::$errors;
			}
		}
		if ( ! Cfg::mutated( 'latestatics' ) ) {
			self::resetLateClasses();
		}
		foreach ( Cfg::mutated( 'fstatics' ) ? [] : self::$fstatics as [ $f, $sv ] ) {
			if ( is_array( $f ) ) {
				\uopz_set_static( $f[0], $f[1], $sv );
			} else {
				\uopz_set_static( $f, $sv );
			}
		}

		// 5. caches, identity, db
		if ( ! Cfg::mutated( 'cache' ) ) {
			\wp_cache_flush_runtime();
		}
		global $wpdb, $wp_object_cache;
		foreach ( [ 'cache_hits', 'cache_misses' ] as $p ) {
			if ( property_exists( $wp_object_cache, $p ) ) {
				$wp_object_cache->$p = 0;
			}
		}
		$wpdb->flush();
		$wpdb->num_queries = 0;
		$wpdb->last_query  = '';
		$wpdb->last_error  = '';
		$wpdb->func_call   = '';
		if ( ! empty( $wpdb->queries ) ) {
			$wpdb->queries = [];
		}
		if ( ! Cfg::mutated( 'identity' ) ) {
			$GLOBALS['current_user'] = null; // re-determined from THIS request's cookies by WP::init()
		}
		\timer_start();
	}

	/**
	 * Classes first autoloaded during a request were not there at the checkpoint, so their static properties were never
	 * captured and would persist into the next request (found with WooCommerce: ProductsStore::$products & co). A fresh
	 * process would see their declared defaults, so that is what they are reset to.
	 */
	private static function resetLateClasses(): void {
		self::$lateClasses = 0;
		foreach ( get_declared_classes() as $c ) {
			if ( isset( self::$bootClasses[ $c ] ) ) {
				continue;
			}
			++self::$lateClasses;
			if ( ! isset( self::$late[ $c ] ) ) {
				$props = [];
				$rc    = new \ReflectionClass( $c );
				if ( $rc->isUserDefined() && ! str_starts_with( $c, 'WpWorker\\' ) ) {
					$defaults = $rc->getDefaultProperties();
					foreach ( $rc->getProperties( \ReflectionProperty::IS_STATIC ) as $p ) {
						if ( $p->getDeclaringClass()->getName() === $c && ! $p->isReadOnly() && array_key_exists( $p->getName(), $defaults ) ) {
							$props[] = [ $p, $defaults[ $p->getName() ] ];
						}
					}
					foreach ( $rc->getMethods() as $m ) {
						if ( $m->getDeclaringClass()->getName() === $c && ! $m->isAbstract() && $m->getStaticVariables() ) {
							++self::$lateFstatics;
						}
					}
				}
				self::$late[ $c ] = $props;
			}
			foreach ( self::$late[ $c ] as [ $p, $d ] ) {
				try {
					$p->setValue( $d );
				} catch ( \Throwable ) {
					++self::$errors;
				}
			}
		}
	}

	/** Re-run the init callbacks that depend on the request or the user. */
	public static function replayInit(): void {
		foreach ( self::REQUEST_INIT as $fn ) {
			if ( function_exists( $fn ) ) {
				$fn();
			}
		}
	}
}

/** L2: re-derive what wp-settings.php computed from the request. */
final class Surface {
	/** @var ?array<string,array<string,mixed>> the baked extras (inline scripts, localized data) of a WP_Scripts built for the ANONYMOUS boot visitor */
	private static ?array $bootExtras = null;
	private static string $bootLocale = '';

	/** @return array<string,array<string,mixed>> */
	private static function extras( \WP_Scripts $s ): array {
		$out = [];
		foreach ( $s->registered as $h => $dep ) {
			if ( $dep->extra ) {
				$out[ $h ] = $dep->extra;
			}
		}
		return $out;
	}

	/** At the checkpoint, before the snapshot. */
	public static function bootScripts(): void {
		if ( ( $GLOBALS['wp_scripts'] ?? null ) instanceof \WP_Scripts ) {
			self::$bootExtras = self::extras( new \WP_Scripts() );
			self::$bootLocale = \get_user_locale();
		}
	}

	/**
	 * Core bakes identity into the registered scripts when WP_Scripts is first built: wp_create_nonce('wp_rest') (script-loader.php:362,
	 * :834), the user id (:400), the user locale (:135, :427). The worker builds it at boot for an anonymous visitor and restores it each
	 * request, so every user would be served the anonymous values (the store differential printed one nonce for three users, and
	 * userId = 0 for a logged-in customer). Classic builds a fresh WP_Scripts per request.
	 *
	 * For a logged-in (or non-default-locale) request: build a fresh WP_Scripts, and wherever its baked values differ from the boot-time
	 * fresh one, patch the same value into the restored object. That keeps scripts plugins registered at `init` (which a wholesale
	 * replacement would lose) and fixes every core-baked value at once, plugin filters on wp_default_scripts included.
	 * Anonymous requests have identical values: skipped, no cost.
	 */
	public static function rebakeIdentity(): void {
		$old = $GLOBALS['wp_scripts'] ?? null;
		if ( null === self::$bootExtras || ! $old instanceof \WP_Scripts || ( 0 === \get_current_user_id() && \get_user_locale() === self::$bootLocale ) ) {
			return;
		}
		$now = self::extras( new \WP_Scripts() );
		foreach ( self::$bootExtras as $h => $ex ) {
			foreach ( $ex as $k => $bv ) {
				$nv = $now[ $h ][ $k ] ?? null;
				if ( $nv === $bv || ! isset( $old->registered[ $h ]->extra[ $k ] ) ) {
					continue;
				}
				$cur = &$old->registered[ $h ]->extra[ $k ];
				if ( is_array( $bv ) && is_array( $nv ) && is_array( $cur ) ) {
					foreach ( $bv as $i => $be ) {
						$pos = array_search( $be, $cur, true );
						if ( isset( $nv[ $i ] ) && $nv[ $i ] !== $be && false !== $pos ) {
							$cur[ $pos ] = $nv[ $i ];
						}
					}
				} elseif ( is_string( $bv ) && is_string( $nv ) && is_string( $cur ) ) {
					$cur = str_replace( $bv, $nv, $cur );
				}
				unset( $cur );
			}
		}
	}

	public static function prime(): void {
		$_SERVER = Server::frontController( $_SERVER );
		\wp_fix_server_vars();
		\wp_magic_quotes(); // slashes $_GET/$_POST/$_COOKIE/$_SERVER and rebuilds $_REQUEST
		self::browserGlobals();
	}

	/**
	 * Mirror of the request-dependent part of wp-includes/vars.php (that file declares functions, so it cannot
	 * be included twice). $pagenow is always index.php for the front controller. Guarded by the tripwire.
	 */
	private static function browserGlobals(): void {
		global $pagenow, $is_lynx, $is_gecko, $is_winIE, $is_macIE, $is_opera, $is_NS4, $is_safari, $is_chrome, $is_iphone, $is_IE, $is_edge, $is_apache, $is_IIS, $is_iis7, $is_nginx, $is_caddy;
		$pagenow = 'index.php';
		$is_lynx = $is_gecko = $is_winIE = $is_macIE = $is_opera = $is_NS4 = $is_safari = $is_chrome = $is_iphone = $is_edge = false;
		$ua = $_SERVER['HTTP_USER_AGENT'] ?? null;
		if ( null !== $ua ) {
			if ( str_contains( $ua, 'Lynx' ) ) {
				$is_lynx = true;
			} elseif ( str_contains( $ua, 'Edg' ) ) {
				$is_edge = true;
			} elseif ( str_contains( $ua, 'Opera' ) || str_contains( $ua, 'OPR/' ) ) {
				$is_opera = true;
			} elseif ( false !== stripos( $ua, 'chrome' ) ) {
				if ( false !== stripos( $ua, 'chromeframe' ) ) {
					$is_chrome = (bool) apply_filters( 'use_google_chrome_frame', is_admin() );
					if ( $is_chrome ) {
						header( 'X-UA-Compatible: chrome=1' );
					}
					$is_winIE = ! $is_chrome;
				} else {
					$is_chrome = true;
				}
			} elseif ( false !== stripos( $ua, 'safari' ) ) {
				$is_safari = true;
			} elseif ( ( str_contains( $ua, 'MSIE' ) || str_contains( $ua, 'Trident' ) ) && str_contains( $ua, 'Win' ) ) {
				$is_winIE = true;
			} elseif ( str_contains( $ua, 'MSIE' ) && str_contains( $ua, 'Mac' ) ) {
				$is_macIE = true;
			} elseif ( str_contains( $ua, 'Gecko' ) ) {
				$is_gecko = true;
			} elseif ( str_contains( $ua, 'Nav' ) && str_contains( $ua, 'Mozilla/4.' ) ) {
				$is_NS4 = true;
			}
		}
		if ( $is_safari && false !== stripos( (string) $ua, 'mobile' ) ) {
			$is_iphone = true;
		}
		$is_IE     = ( $is_macIE || $is_winIE );
		$sw        = $_SERVER['SERVER_SOFTWARE'];
		$is_apache = ( str_contains( $sw, 'Apache' ) || str_contains( $sw, 'LiteSpeed' ) );
		$is_nginx  = str_contains( $sw, 'nginx' );
		$is_caddy  = ( str_contains( $sw, 'Caddy' ) || str_contains( $sw, 'FrankenPHP' ) );
		$is_IIS    = ! $is_apache && ( str_contains( $sw, 'Microsoft-IIS' ) || str_contains( $sw, 'ExpressionDevServer' ) );
		$is_iis7   = $is_IIS && (int) substr( $sw, strpos( $sw, 'Microsoft-IIS/' ) + 14 ) >= 7;
	}
}

final class Census {
	private static array $bootFp = [];
	/** @var array<string,array<string,string>> depth-1 breakdown, used only to name what changed */
	private static array $bootSub = [];
	private static array $sub = [];

	private static function sub( string $key, mixed $v ): void {
		$rows = [];
		if ( is_array( $v ) ) {
			foreach ( $v as $k => $x ) {
				$s = [];
				$rows[ (string) $k ] = self::fp( $x, 1, $s );
			}
		} elseif ( is_object( $v ) && ! $v instanceof \Closure ) {
			foreach ( get_mangled_object_vars( $v ) as $k => $x ) {
				$s = [];
				$rows[ str_replace( "\0", '|', (string) $k ) ] = self::fp( $x, 1, $s );
			}
		}
		self::$sub[ $key ] = $rows;
	}

	private static function fp( mixed $v, int $depth = 0, array &$seen = [] ): string {
		if ( $depth > 10 ) {
			return 'deep';
		}
		if ( is_array( $v ) ) {
			$h = hash_init( 'xxh3' );
			foreach ( $v as $k => $x ) {
				hash_update( $h, $k . '=>' . self::fp( $x, $depth + 1, $seen ) . ';' );
			}
			return 'a' . count( $v ) . ':' . hash_final( $h );
		}
		if ( $v instanceof \Closure ) {
			$r = new \ReflectionFunction( $v );
			return 'closure:' . $r->getFileName() . ':' . $r->getStartLine();
		}
		if ( $v instanceof \mysqli || $v instanceof \mysqli_result || $v instanceof \UnitEnum || $v instanceof \wpdb || $v instanceof \WP_Object_Cache ) {
			return 'opaque:' . $v::class;
		}
		if ( is_object( $v ) ) {
			$id = spl_object_id( $v );
			if ( isset( $seen[ $id ] ) ) {
				return 'ref:' . $v::class;
			}
			$seen[ $id ] = true;
			$h = hash_init( 'xxh3' );
			foreach ( (array) $v as $k => $x ) {
				hash_update( $h, str_replace( "\0", '|', (string) $k ) . '=>' . self::fp( $x, $depth + 1, $seen ) . ';' );
			}
			return 'o:' . $v::class . ':' . hash_final( $h );
		}
		if ( is_resource( $v ) ) {
			return 'res';
		}
		return 's:' . serialize( $v );
	}

	/** @return array<string,string> fingerprints keyed by place */
	public static function take(): array {
		$out = [];
		foreach ( $GLOBALS as $k => $v ) {
			if ( in_array( $k, [ 'GLOBALS', '_GET', '_POST', '_COOKIE', '_FILES', '_SERVER', '_REQUEST', '_ENV', 'argv', 'argc' ], true ) || str_starts_with( $k, '__w' ) || in_array( $k, [ 'wpdb', 'wp_object_cache', 'current_user', 'timestart' ], true ) /* reset by explicit calls, see State::restore */ ) {
				continue;
			}
			$seen = [];
			$out[ "global:$k" ] = self::fp( $v, 0, $seen );
			self::sub( "global:$k", $v );
			if ( 'wp_filter' === $k ) {
				foreach ( $v as $name => $hook ) {
					$s = [];
					$out[ "hook:$name" ] = self::fp( $hook->callbacks ?? [], 0, $s );
					self::sub( "hook:$name", $hook->callbacks ?? [] );
				}
			}
		}
		foreach ( get_declared_classes() as $c ) {
			$rc = new \ReflectionClass( $c );
			if ( ! $rc->isUserDefined() || str_starts_with( $c, 'WpWorker\\' ) ) {
				continue;
			}
			foreach ( $rc->getProperties( \ReflectionProperty::IS_STATIC ) as $p ) {
				if ( $p->getDeclaringClass()->getName() === $c && $p->isInitialized() ) {
					$seen = [];
					$out[ "static:$c::$" . $p->getName() ] = self::fp( $p->getValue(), 0, $seen );
					self::sub( "static:$c::$" . $p->getName(), $p->getValue() );
				}
			}
			foreach ( $rc->getMethods() as $m ) {
				if ( $m->getDeclaringClass()->getName() === $c && ( $sv = $m->getStaticVariables() ) ) {
					$seen = [];
					$out[ "mstatic:$c::" . $m->getName() ] = self::fp( $sv, 0, $seen );
				}
			}
		}
		foreach ( get_defined_functions()['user'] as $f ) {
			if ( $sv = ( new \ReflectionFunction( $f ) )->getStaticVariables() ) {
				$seen = [];
				$out[ "fstatic:$f" ] = self::fp( $sv, 0, $seen );
			}
		}
		// Declared benign (listed, not hidden). COMMENTS_TEMPLATE: define()d once, always `true`, never read by core (comment-template.php:1633).
		// REST_REQUEST: the rest pool defines it (once per worker, after wp_loaded): a pool property, like the routing that created the pool.
		$benign = [ 'COMMENTS_TEMPLATE', 'REST_REQUEST' ];
		foreach ( get_defined_constants( true )['user'] ?? [] as $k => $_ ) {
			if ( in_array( $k, $benign, true ) ) {
				continue;
			}
			$out[ "const:$k" ] = '1';
		}
		return $out;
	}

	public static function bootstrap(): void {
		self::$bootFp  = self::take();
		self::$bootSub = self::$sub;
	}

	public static function diff( array $now ): array {
		$d = [];
		foreach ( $now as $k => $v ) {
			if ( ! isset( self::$bootFp[ $k ] ) ) {
				// A class first loaded after the checkpoint has no baseline: its statics must equal their declared defaults.
				if ( preg_match( '/^static:(.+)::\$(\w+)$/', $k, $m ) && class_exists( $m[1], false ) ) {
					$def = ( new \ReflectionClass( $m[1] ) )->getDefaultProperties();
					$seen = [];
					if ( array_key_exists( $m[2], $def ) && self::fp( $def[ $m[2] ], 0, $seen ) === $v ) {
						continue;
					}
				}
				$d[] = "+$k";
			} elseif ( self::$bootFp[ $k ] !== $v ) {
				$changed = [];
				foreach ( ( self::$sub[ $k ] ?? [] ) + ( self::$bootSub[ $k ] ?? [] ) as $sk => $_ ) {
					if ( ( self::$sub[ $k ][ $sk ] ?? null ) !== ( self::$bootSub[ $k ][ $sk ] ?? null ) ) {
						$changed[] = $sk;
					}
				}
				$d[] = "~$k" . ( $changed ? ' {' . implode( ',', array_slice( $changed, 0, 6 ) ) . ( count( $changed ) > 6 ? ',…' : '' ) . '}' : '' );
			}
		}
		foreach ( self::$bootFp as $k => $_ ) {
			if ( ! isset( $now[ $k ] ) ) {
				$d[] = "-$k";
			}
		}
		sort( $d );
		return $d;
	}

	public static function log( array $rec ): void {
		file_put_contents( '/tmp/wp-worker-census.jsonl', json_encode( $rec ) . "\n", FILE_APPEND );
	}
}

/** Thrown from a wp_loaded callback at PHP_INT_MIN priority to stop the boot right before wp_loaded fires. */
final class BootHalt extends \Error {
}

/**
 * Per-plugin profiles (worker/profiles/*.php), loaded only for ACTIVE plugins. The generic restore needs no per-plugin rules; a profile
 * is only for a plugin that derives request state inside `init`, which the worker runs once at boot.
 */
final class Profiles {
	/** @var list<callable> */
	public static array $replay = [];
	/** @var list<string> */
	public static array $active = [];

	public static function load(): void {
		$active = (array) \get_option( 'active_plugins', [] );
		foreach ( glob( __DIR__ . '/profiles/*.php' ) ?: [] as $file ) {
			$p = require $file;
			if ( in_array( $p['plugin'] ?? '', $active, true ) ) {
				self::$active[] = basename( $file, '.php' );
				array_push( self::$replay, ...( $p['replay'] ?? [] ) );
			}
		}
	}

	/**
	 * Remove every hook whose callback is a method of one of these objects (or of an object they hold, two levels deep). Used by a profile
	 * before it replaces request-state objects that registered hooks at boot, so the stale instance does not keep acting beside the new one.
	 */
	public static function unhookObjectsOf( object ...$roots ): int {
		$ids = [];
		$collect = static function ( object $o, int $depth ) use ( &$collect, &$ids ): void {
			if ( isset( $ids[ spl_object_id( $o ) ] ) || $o instanceof \Closure ) {
				return;
			}
			$ids[ spl_object_id( $o ) ] = true;
			if ( $depth < 2 ) {
				foreach ( (array) $o as $v ) {
					if ( is_object( $v ) ) {
						$collect( $v, $depth + 1 );
					}
				}
			}
		};
		foreach ( $roots as $r ) {
			$collect( $r, 0 );
		}
		$n = 0;
		foreach ( $GLOBALS['wp_filter'] as $name => $hook ) {
			foreach ( $hook->callbacks as $priority => $cbs ) {
				foreach ( $cbs as $cb ) {
					$f = $cb['function'];
					if ( is_array( $f ) && is_object( $f[0] ) && isset( $ids[ spl_object_id( $f[0] ) ] ) ) {
						\remove_filter( $name, $f, $priority );
						++$n;
					}
				}
			}
		}
		return $n;
	}

	/**
	 * Run $fn, then call the callbacks it newly registered on an action that has ALREADY fired this request (here: `init`, run once at
	 * boot). A catch-up for code that decides at init, from the current user, which hooks to register.
	 */
	public static function catchUp( string $hook, callable $fn ): int {
		$seen = [];
		foreach ( $GLOBALS['wp_filter'][ $hook ]->callbacks ?? [] as $priority => $cbs ) {
			foreach ( array_keys( $cbs ) as $id ) {
				$seen[ $priority ][ $id ] = true;
			}
		}
		$fn();
		$new = [];
		foreach ( $GLOBALS['wp_filter'][ $hook ]->callbacks ?? [] as $priority => $cbs ) {
			foreach ( $cbs as $id => $cb ) {
				if ( ! isset( $seen[ $priority ][ $id ] ) ) {
					$new[ $priority ][] = $cb;
				}
			}
		}
		ksort( $new );
		$n = 0;
		foreach ( $new as $cbs ) {
			foreach ( $cbs as $cb ) {
				\call_user_func_array( $cb['function'], [] );
				++$n;
			}
		}
		return $n;
	}

	public static function replay(): void {
		foreach ( self::$replay as $cb ) {
			$cb();
		}
	}
}

final class Runtime {
	public static int $n = 0;
	public static string $bootId = '';
	public static bool $recycle = false;
	public static int $watchDrift = 0;
	public static array $bootFiles = [];
	public static ?\ExcimerProfiler $profiler = null;
	/** @var array<string,float> accumulated ns per phase (only with WP_WORKER_STATS=1) */
	public static array $timing = [];
	private static int $tMark = 0;

	private static function lap( string $phase ): void {
		if ( Cfg::$stats ) {
			$now = hrtime( true );
			self::$timing[ $phase ] = ( self::$timing[ $phase ] ?? 0 ) + ( $now - self::$tMark );
			self::$tMark = $now;
		}
	}

	public static function boot(): void {
		Cfg::load();
		self::$bootId = bin2hex( random_bytes( 4 ) );
		// Pretend to be an anonymous GET / through the front controller, exactly like a classic request would.
		$_SERVER = Server::frontController( $_SERVER + [] );
		$_SERVER += [ 'REQUEST_METHOD' => 'GET', 'REQUEST_URI' => '/', 'QUERY_STRING' => '', 'SERVER_PROTOCOL' => 'HTTP/1.1', 'HTTP_HOST' => 'wp.test', 'SERVER_NAME' => 'wp.test', 'REMOTE_ADDR' => '127.0.0.1', 'SERVER_PORT' => '80' ];
		$_SERVER['REQUEST_METHOD'] = 'GET';
		$_SERVER['REQUEST_URI']    = '/';
		define( 'WP_USE_THEMES', true );
	}

	/** Set when the tripwire does not match: every request then gets a 503 instead of a possibly wrong page. */
	public static ?string $disabled = null;

	/** @var array<string,int> user constants that exist at the checkpoint */
	public static array $bootConsts = [];
	public static int $constRecycles = 0;
	public static int $preloadSkipped = 0;

	/**
	 * Opt-in (WP_WORKER_PRELOAD=classmap): declare every class in each active plugin's Composer classmap BEFORE the checkpoint, so that
	 * the snapshot sees their statics and method statics. Loading a class runs no request logic, but a class whose parent is missing
	 * would be a fatal at boot, hence opt-in.
	 */
	private static function preloadClassmaps(): int {
		$n = 0;
		foreach ( (array) get_option( 'active_plugins', [] ) as $plugin ) {
			$map = WP_PLUGIN_DIR . '/' . dirname( $plugin ) . '/vendor/composer/autoload_classmap.php';
			if ( ! is_file( $map ) ) {
				continue;
			}
			$root = WP_PLUGIN_DIR . '/' . dirname( $plugin ) . '/';
			foreach ( (array) require $map as $class => $file ) {
				// the plugin's own code only: bundled third-party packages (and Composer plugins) may need parents that are not installed
				if ( ! str_starts_with( (string) $file, $root ) || str_starts_with( (string) $file, $root . 'vendor/' ) || preg_match( '~/(admin|cli|blocks-registry)/~i', substr( (string) $file, strlen( $root ) - 1 ) ) || preg_match( '/\\\\(Tests?|Fixtures?)\\\\/', $class ) ) {
					continue;
				}
				try {
					if ( class_exists( $class ) || interface_exists( $class ) || trait_exists( $class ) ) {
						++$n;
					}
				} catch ( \Throwable ) {
					++self::$preloadSkipped; // parent/interface not available in this context (e.g. needs wp-admin): load lazily as before
				}
			}
		}
		return $n;
	}

	public static function checkpoint(): void {
		if ( 'classmap' === Cfg::env( 'WP_WORKER_PRELOAD', '' ) ) {
			error_log( 'wp-worker: preloaded ' . self::preloadClassmaps() . ' classes, skipped ' . self::$preloadSkipped );
		}
		self::$bootConsts = array_flip( array_keys( get_defined_constants( true )['user'] ?? [] ) );
		if ( 'off' !== Cfg::env( 'WP_WORKER_TRIPWIRE', 'on' ) ) {
			$bad = Tripwire::verify( Cfg::$abspath, __DIR__ . '/tripwire.json' );
			if ( $bad ) {
				self::$disabled = implode( '; ', $bad );
				error_log( 'wp-worker: TRIPWIRE mismatch, refusing to serve: ' . self::$disabled );
			}
		}
		if ( Cfg::$profile ) {
			self::$profiler = new \ExcimerProfiler();
			self::$profiler->setPeriod( 0.0005 );
			self::$profiler->setEventType( EXCIMER_REAL );
			self::$profiler->start();
		}
		Profiles::load();
		if ( Cfg::on( 'l3' ) ) {
			Flow::install();
		}
		if ( Cfg::on( 'l4' ) ) {
			Surface::bootScripts();
			// make sure lazily-created request-independent singletons exist before the snapshot
			$GLOBALS['wp_filter'] ?? null;
			State::capture();
		} elseif ( Cfg::on( 'l5' ) ) {
			State::$watchHash = State::watchHash( State::$watchParts );
		}
		if ( Cfg::$census ) {
			self::$bootFiles = get_included_files();
			Census::bootstrap();
		}
	}

	public static function handle(): void {
		$obBase = ob_get_level();
		if ( Cfg::$debug ) {
			ob_start();
			$obBase++;
		}
		$t0     = hrtime( true );
		$info   = [ 'uri' => $_SERVER['REQUEST_URI'] ?? '' ];
		self::$n++;
		self::$tMark = $t0;
		try {
			if ( Cfg::on( 'l4' ) ) {
				State::restore();
			}
			self::lap( 'restore' );
			if ( null !== self::$disabled ) {
				http_response_code( 503 );
				header( 'X-WP-Worker: tripwire' );
				echo 'Worker disabled: WordPress core differs from the version this worker was validated against';
				return;
			}
			Flow::$dieDepth = 0;
			if ( Cfg::on( 'l2' ) ) {
				Surface::prime();
			}
			if ( Cfg::on( 'l5' ) && ! self::dbReady() ) {
				http_response_code( 503 );
				header( 'Retry-After: 1' );
				header( 'Content-Type: text/plain; charset=utf-8' );
				header( 'Cache-Control: no-store' );
				echo 'Database unavailable';
				$info['end'] = 'db-down';
				return;
			}
			if ( Cfg::$stats && str_contains( $_SERVER['REQUEST_URI'] ?? '', '/__wpw/stats' ) ) {
				self::stats();
				return;
			}
			if ( self::$profiler && str_contains( $_SERVER['REQUEST_URI'] ?? '', '/__wpw/profile' ) ) {
				self::$profiler->stop();
				$log = self::$profiler->flush();
				header( 'Content-Type: application/json' );
				echo json_encode( [ 'samples' => count( $log ), 'requests' => self::$n, 'byFunction' => $log->aggregateByFunction(), 'collapsed' => $log->formatCollapsed() ] );
				self::$profiler->start();
				return;
			}
			if ( Cfg::on( 'l5' ) && State::$watchHash !== State::watchHash( $nowParts ) ) {
				$changed = implode( ',', array_keys( array_diff_assoc( $nowParts, State::$watchParts ) ) );
				error_log( 'wp-worker: option drift (' . $changed . '), recycling' );
				// The DB changed state we copied into memory at boot. Never serve from it:
				// ask the client to retry (same method, same body) and recycle this worker.
				self::$recycle = true;
				self::$watchDrift++;
				http_response_code( 307 );
				header( 'Location: ' . ( $_SERVER['REQUEST_URI'] ?? '/' ) );
				header( 'Cache-Control: no-store' );
				header( 'X-WP-Worker: recycled-after-drift ' . $changed );
				return;
			}
			self::lap( 'prime+guard' );
			if ( Cfg::on( 'l4' ) ) {
				State::replayInit();
			}
			Profiles::replay();
			Surface::rebakeIdentity();
			self::lap( 'replay_init' );
			// The checkpoint was taken just BEFORE wp_loaded, so it fires here, per request, like classic does: that is where plugins
			// process the request (form handlers, add-to-cart, cart-from-session). Firing it only at boot would silently skip them.
			\do_action( 'wp_loaded' );
			if ( 'rest' === Cfg::$pool && ! defined( 'REST_REQUEST' ) ) {
				define( 'REST_REQUEST', true ); // defined AFTER wp_loaded, as in a real REST request; constant for the pool from then on
			}
			self::lap( 'wp_loaded' );
			\wp();
			self::lap( 'wp_main(parse+query)' );
			require Cfg::$abspath . 'wp-includes/template-loader.php';
			self::lap( 'template_render' );
		} catch ( EndRequest $e ) {
			$info['end'] = $e->getMessage();
		} catch ( \Throwable $e ) {
			self::$recycle = true;
			error_log( 'wp-worker: uncaught ' . $e::class . ': ' . $e->getMessage() . ' @ ' . $e->getFile() . ':' . $e->getLine() );
			if ( ! headers_sent() ) {
				http_response_code( 500 );
			}
			while ( ob_get_level() > $obBase ) {
				ob_end_clean();
			}
			echo 'Internal Server Error';
			$info['end'] = 'throwable';
		} finally {
			self::lap( 'exception_unwind' );
			if ( Cfg::on( 'l3' ) ) {
				try {
					\shutdown_action_hook(); // what register_shutdown_function does at the end of a classic request
				} catch ( EndRequest ) {
				}
				while ( ob_get_level() > $obBase ) {
					ob_end_flush();
				}
			}
		}
		self::lap( 'shutdown_flush' );
		if ( Cfg::$debug ) {
			error_log( sprintf( 'wp-worker debug: n=%d uri=%s end=%s ob_len=%d ob_level=%d base=%d status=%d', self::$n, $_SERVER['REQUEST_URI'] ?? '', $info['end'] ?? '-', (int) ob_get_length(), ob_get_level(), $obBase, http_response_code() ) );
			while ( ob_get_level() > $obBase - 1 ) {
				ob_end_flush();
			}
		}
		if ( Cfg::on( 'l5' ) ) {
			global $wpdb;
			if ( ! empty( $wpdb->last_error ) && preg_match( '/gone away|Lost connection|Connection refused|Too many connections/i', (string) $wpdb->last_error ) ) {
				self::$recycle = true;
				$info['db'] = 'recycle';
			}
			if ( memory_get_usage( true ) > Cfg::$memLimitBytes ) {
				self::$recycle = true;
			}
			if ( 'recycle' === Cfg::$constPolicy ) {
				$bad = array_diff( array_keys( array_diff_key( get_defined_constants( true )['user'] ?? [], self::$bootConsts ) ), array_merge( Cfg::$constAllow, 'rest' === Cfg::$pool ? [ 'REST_REQUEST' ] : [] ) );
				if ( $bad ) {
					self::$recycle = true;
					++self::$constRecycles;
					$info['const'] = implode( ',', $bad );
					error_log( 'wp-worker: recycling, request left constants behind: ' . $info['const'] );
				}
			}
		}
		if ( Cfg::$census ) {
			self::census( $info, $t0 );
		}
	}

	/** wpdb marks itself not-ready after a failed connect and never recovers; in a long-lived worker that must be undone. */
	private static function dbReady(): bool {
		global $wpdb;
		if ( $wpdb->ready && ! empty( $wpdb->dbh ) ) {
			return true;
		}
		$retries = $wpdb->reconnect_retries;
		$wpdb->reconnect_retries = 1;
		$wpdb->ready = true;
		$ok = $wpdb->check_connection( false );
		$wpdb->reconnect_retries = $retries;
		$wpdb->ready = (bool) $ok;
		return (bool) $ok;
	}

	/** Test-only (WP_WORKER_STATS=1): state of this worker thread right after reset, i.e. what a request would start from. */
	private static function stats(): void {
		$cbs = 0;
		foreach ( $GLOBALS['wp_filter'] as $h ) {
			foreach ( $h->callbacks as $c ) {
				$cbs += count( $c );
			}
		}
		$rss = 0;
		if ( preg_match( '/VmRSS:\s+(\d+)/', (string) @file_get_contents( '/proc/self/status' ), $m ) ) {
			$rss = (int) $m[1];
		}
		$dep = static fn( $o ) => $o ? [ 'registered' => count( $o->registered ), 'queue' => count( $o->queue ), 'done' => count( $o->done ), 'to_do' => count( $o->to_do ) ] : null;
		header( 'Content-Type: application/json' );
		echo json_encode( [
			'const_recycles' => self::$constRecycles, 'restore_errors' => State::$errors, 'late_classes' => State::$lateClasses, 'late_fstatics_unresettable' => State::$lateFstatics, 'restore_skipped' => State::$restoreSkipped, 'profiles' => Profiles::$active, 'bootId' => self::$bootId, 'pid' => getmypid(), 'pool' => Cfg::$pool, 'n' => self::$n, 'mem' => memory_get_usage(), 'mem_real' => memory_get_usage( true ), 'peak' => memory_get_peak_usage(), 'rss_kb' => $rss,
			'hooks' => count( $GLOBALS['wp_filter'] ), 'callbacks' => $cbs, 'actions_total' => array_sum( $GLOBALS['wp_actions'] ), 'filters_total' => array_sum( $GLOBALS['wp_filters'] ?? [] ),
			'globals' => count( $GLOBALS ), 'included_files' => count( get_included_files() ), 'scripts' => $dep( $GLOBALS['wp_scripts'] ?? null ), 'styles' => $dep( $GLOBALS['wp_styles'] ?? null ),
			'timing_ms_per_req' => array_map( static fn( $ns ) => round( $ns / 1e6 / max( 1, self::$n - 1 ), 3 ), self::$timing ), 'did_init' => did_action( 'init' ), 'did_wp_loaded' => did_action( 'wp_loaded' ), 'graph' => State::$graphObjects, 'drift' => self::$watchDrift,
		] );
	}

	private static function census( array $info, int $t0 ): void {
		$files = array_values( array_diff( get_included_files(), self::$bootFiles ) );
		$dirty = Census::diff( Census::take() );
		if ( Cfg::on( 'l4' ) ) {
			State::restore();
			$residual = Census::diff( Census::take() );
		} else {
			$residual = $dirty;
		}
		Census::log( $info + [ 'n' => self::$n, 'pid' => getmypid(), 'dirty' => $dirty, 'residual' => $residual, 'new_files' => array_map( static fn( $f ) => str_replace( Cfg::$abspath, '', $f ), $files ), 'graph' => State::$graphObjects, 'fstatics' => State::staticCount(), 'mem' => memory_get_usage(), 'hooks' => count( $GLOBALS['wp_filter'] ), 'ms' => round( ( hrtime( true ) - $t0 ) / 1e6, 2 ) ] );
	}
}

/** Fail fast instead of crash-looping: if the DB is unreachable at (re)boot, answer 503 until it is back, then restart clean. */
final class Preflight {
	public static function dbUp(): bool {
		$host = Cfg::env( 'WP_DB_HOST' );
		if ( null === $host ) {
			return true; // not configured: let WordPress decide
		}
		$m = mysqli_init();
		$m->options( MYSQLI_OPT_CONNECT_TIMEOUT, 1 );
		mysqli_report( MYSQLI_REPORT_OFF );
		$ok = @$m->real_connect( $host, Cfg::env( 'WP_DB_USER', 'wp' ), Cfg::env( 'WP_DB_PASSWORD', 'wp' ), Cfg::env( 'WP_DB_NAME', 'wp' ) );
		if ( $ok ) {
			$m->close();
		}
		return (bool) $ok;
	}

	public static function waitUntilUp(): void {
		if ( self::dbUp() ) {
			return;
		}
		error_log( 'wp-worker: database unreachable at boot, serving 503 until it is back' );
		do {
			$keep = \frankenphp_handle_request( static function (): void {
				http_response_code( 503 );
				header( 'Retry-After: 1' );
				header( 'Cache-Control: no-store' );
				echo 'Database unavailable';
			} );
			\usleep( 200000 );
		} while ( $keep && ! self::dbUp() );
		exit( 0 ); // restart the worker script: a clean boot
	}
}

// ---- worker entry (global scope: WordPress globals must live here) ----
\ignore_user_abort( true );
require __DIR__ . '/tripwire.php';
Runtime::boot();
Preflight::waitUntilUp();
// Stop the boot right BEFORE wp_loaded (a pre-populated $wp_filter is turned into WP_Hook objects by plugin.php).
$GLOBALS['wp_filter'] = [ 'wp_loaded' => [ PHP_INT_MIN => [ 'wpworker_halt' => [ 'function' => static function (): void {
	throw new BootHalt( 'boot stops before wp_loaded' );
}, 'accepted_args' => 0 ] ] ] ];
try {
	require '/app/wp-config.php'; // -> wp-settings.php -> ... -> do_action( 'wp_loaded' ) -> halted
} catch ( BootHalt ) {
	// Undo what the interrupted do_action( 'wp_loaded' ) left behind, so the first real wp_loaded starts from a clean slate.
	$GLOBALS['wp_current_filter'] = [];
	if ( isset( $GLOBALS['wp_actions']['wp_loaded'] ) && --$GLOBALS['wp_actions']['wp_loaded'] <= 0 ) {
		unset( $GLOBALS['wp_actions']['wp_loaded'] );
	}
	$GLOBALS['wp_filter']['wp_loaded']->remove_all_filters( PHP_INT_MIN );
	( function (): void { // private state of the WP_Hook that was interrupted in the middle of do_action()
		$this->nesting_level    = 0;
		$this->iterations       = [];
		$this->current_priority = [];
		$this->doing_action     = false;
	} )->call( $GLOBALS['wp_filter']['wp_loaded'] );
}
Runtime::checkpoint();

$__wMax = Cfg::$maxRequests;
$__wHandler = static function (): void {
	Runtime::handle();
};
for ( $__wI = 0; ; $__wI++ ) {
	$__wKeep = \frankenphp_handle_request( $__wHandler );
	\gc_collect_cycles();
	if ( ! $__wKeep || Runtime::$recycle || ( $__wMax > 0 && Runtime::$n >= $__wMax ) ) {
		break; // script ends -> FrankenPHP starts a fresh worker (fresh boot)
	}
}
