<?php
/**
 * Fork-per-request spike (design 3c in docs/spec.md). NOT a server: measures the per-request cost of
 *   "boot WordPress once in a parent, fork a copy-on-write child per request, child renders, child exits".
 * Isolation is by construction (every request starts from the pre-booted parent image). The only shared resource is the DB
 * socket, so the parent holds no connection and each child connects for itself.
 *
 * Usage (inside the NTS php-fpm image with pcntl): php fork-spike.php [N=300] [URI=/]
 */

declare(strict_types=1);

$n   = (int) ( $argv[1] ?? 300 );
$uri = $argv[2] ?? '/';

$_SERVER += [
	'HTTP_HOST' => 'wp.test', 'SERVER_NAME' => 'wp.test', 'SERVER_PROTOCOL' => 'HTTP/1.1', 'REQUEST_METHOD' => 'GET',
	'REQUEST_URI' => '/', 'SCRIPT_NAME' => '/index.php', 'PHP_SELF' => '/index.php', 'SCRIPT_FILENAME' => '/app/public/index.php',
	'REMOTE_ADDR' => '127.0.0.1', 'SERVER_SOFTWARE' => 'fork-spike',
];
define( 'WP_USE_THEMES', true );

$t0 = hrtime( true );
ob_start();
require '/app/public/wp-load.php';   // boots through wp_loaded, like a real request would
ob_end_clean();
global $wpdb;
$wpdb->close();                       // parent keeps no connection: a shared socket would be shared state
$bootMs = ( hrtime( true ) - $t0 ) / 1e6;
fwrite( STDERR, sprintf( "parent boot: %.1f ms, rss %.0f MB\n", $bootMs, memory_get_usage( true ) / 1048576 ) );

$lat = [];
$sizes = [];
for ( $i = 0; $i < $n; $i++ ) {
	$t = hrtime( true );
	$pipe = [];
	$pair = stream_socket_pair( STREAM_PF_UNIX, STREAM_SOCK_STREAM, STREAM_IPPROTO_IP );
	$pid  = pcntl_fork();
	if ( 0 === $pid ) {                // ---- child: one request, then exit
		fclose( $pair[0] );
		$_SERVER['REQUEST_URI'] = $uri;
		$_SERVER['REQUEST_TIME_FLOAT'] = microtime( true );
		$wpdb->db_connect( false );        // own connection (parent had none)
		ob_start();
		try {
			wp();
			require ABSPATH . WPINC . '/template-loader.php';
		} catch ( \Throwable $e ) {
			echo 'ERR ' . $e->getMessage();
		}
		$body = ob_get_clean();
		fwrite( $pair[1], (string) strlen( $body ) );
		fclose( $pair[1] );
		posix_kill( posix_getpid(), SIGKILL ); // skip shutdown handlers/destructors: nothing to persist, saves time
	}
	fclose( $pair[1] );
	$size = (int) stream_get_contents( $pair[0] );
	fclose( $pair[0] );
	pcntl_waitpid( $pid, $status );
	$lat[]   = ( hrtime( true ) - $t ) / 1e6;
	$sizes[] = $size;
}
sort( $lat );
$q = static fn( float $p ): float => $lat[ (int) min( count( $lat ) - 1, floor( $p * count( $lat ) ) ) ];
echo json_encode( [
	'uri' => $uri, 'n' => $n, 'parent_boot_ms' => round( $bootMs, 1 ),
	'p50_ms' => round( $q( .5 ), 2 ), 'p95_ms' => round( $q( .95 ), 2 ), 'p99_ms' => round( $q( .99 ), 2 ),
	'bytes_min' => min( $sizes ), 'bytes_max' => max( $sizes ),
] ), "\n";
