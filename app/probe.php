<?php
// Test-only endpoint (outside WordPress): proves OPcache is really on and reports runtime facts.
header( 'Content-Type: application/json' );
$s = function_exists( 'opcache_get_status' ) ? opcache_get_status( false ) : false;
echo json_encode( [
	'sapi'              => PHP_SAPI,
	'php'               => PHP_VERSION,
	'zts'               => PHP_ZTS,
	'opcache_loaded'    => extension_loaded( 'Zend OPcache' ),
	'opcache_enabled'   => $s ? $s['opcache_enabled'] : false,
	'validate_ts'       => ini_get( 'opcache.validate_timestamps' ),
	'jit'               => $s['jit']['enabled'] ?? false,
	'cached_scripts'    => $s['opcache_statistics']['num_cached_scripts'] ?? 0,
	'hits'              => $s['opcache_statistics']['hits'] ?? 0,
	'memory_used'       => $s['memory_usage']['used_memory'] ?? 0,
	'ini'               => [ 'memory_limit' => ini_get( 'memory_limit' ), 'mem' => ini_get( 'opcache.memory_consumption' ) ],
	'pid'               => getmypid(),
] );
