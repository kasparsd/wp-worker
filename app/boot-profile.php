<?php
// Test-only (outside WP): times each boot phase of a classic request. ?uri=/some/path
$__lab_t0 = hrtime( true );
$uri = $_GET['uri'] ?? '/';
$_SERVER['REQUEST_URI'] = $uri;
$_SERVER['QUERY_STRING'] = (string) parse_url( $uri, PHP_URL_QUERY );
parse_str( $_SERVER['QUERY_STRING'], $_GET );
ob_start();
define( 'ABSPATH', '/app/public/' );
require ABSPATH . 'wp-includes/plugin.php';
$__lab_marks = [];
$__lab_m = function ( $n ) use ( &$__lab_marks, $__lab_t0 ) { $__lab_marks[ $n ] = [ round( ( hrtime( true ) - $__lab_t0 ) / 1e6, 3 ), memory_get_usage() ]; };
foreach ( [ 'muplugins_loaded', 'plugins_loaded', 'setup_theme', 'after_setup_theme', 'init', 'wp_loaded', 'parse_request', 'wp', 'template_redirect', 'wp_footer', 'shutdown' ] as $h ) {
	add_action( $h, function () use ( $__lab_m, $h ) { $__lab_m( $h ); }, -9999 );
}
define( 'WP_USE_THEMES', true );
require '/app/wp-config.php';   // runs wp-settings.php (boot) up to wp_loaded
wp();
require ABSPATH . WPINC . '/template-loader.php';
$__lab_m( 'rendered' );
while ( ob_get_level() ) { ob_end_clean(); }
global $wpdb;
header( 'Content-Type: application/json' );
echo json_encode( [ 'marks' => $__lab_marks, 'queries' => $wpdb->num_queries, 'total_ms' => round( ( hrtime( true ) - $__lab_t0 ) / 1e6, 3 ) ] );
