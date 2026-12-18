<?php
// Identical for every variant (classic, worker, fpm). Only DB_NAME differs, via env.
define( 'DB_NAME', getenv( 'WP_DB_NAME' ) ?: 'wp' );
define( 'DB_USER', getenv( 'WP_DB_USER' ) ?: 'wp' );
define( 'DB_PASSWORD', getenv( 'WP_DB_PASSWORD' ) ?: 'wp' );
define( 'DB_HOST', getenv( 'WP_DB_HOST' ) ?: 'db' );
define( 'DB_CHARSET', 'utf8mb4' );
define( 'DB_COLLATE', '' );

// One fixed hostname for every variant so output is byte-comparable.
define( 'WP_HOME', 'http://wp.test' );
define( 'WP_SITEURL', 'http://wp.test' );

foreach ( [ 'AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT' ] as $k ) {
	define( $k, hash( 'sha256', "wp-worker-lab:$k" ) ); // fixed: cookies valid across variants
}

$table_prefix = 'wp_';

define( 'DISABLE_WP_CRON', true );
define( 'AUTOMATIC_UPDATER_DISABLED', true );
define( 'WP_AUTO_UPDATE_CORE', false );
define( 'DISALLOW_FILE_MODS', true );
define( 'WP_DEBUG', false );
define( 'WP_ENVIRONMENT_TYPE', 'production' );
define( 'WP_MEMORY_LIMIT', '256M' );

if ( ! defined( 'ABSPATH' ) ) {
	define( 'ABSPATH', __DIR__ . '/public/' );
}
require_once ABSPATH . 'wp-settings.php';
