<?php
/**
 * Fingerprints of the core code the worker mirrors or depends on. If any of it changes (a WordPress upgrade), the worker
 * refuses to serve instead of silently diverging from core. Regenerate with `node tools/lab.mjs tripwire` after reviewing.
 */

declare(strict_types=1);

namespace WpWorker;

final class Tripwire {
	/** Functions whose behaviour the worker copies, wraps, or relies on at a specific line. */
	public const FUNCTIONS = [ 'rest_api_loaded', 'wp_fix_server_vars', 'wp_magic_quotes', 'load_template', 'wp_redirect', 'wp_die', '_default_wp_die_handler', 'dead_db', 'shutdown_action_hook', 'wp_ob_end_flush_all', 'wp_set_current_user', '_wp_get_current_user', 'timer_start' ];
	/** Files mirrored (vars.php), or whose control flow we depend on (wp-settings.php boot order, template-loader.php). */
	public const FILES = [ 'wp-includes/vars.php', 'wp-includes/template-loader.php', 'wp-settings.php', 'wp-includes/class-wp.php' ];

	/** @return array<string,string> */
	public static function compute( string $abspath ): array {
		$out = [ 'wp_version' => $GLOBALS['wp_version'] ?? '?' ];
		foreach ( self::FUNCTIONS as $f ) {
			$r   = new \ReflectionFunction( $f );
			$src = implode( '', array_slice( file( $r->getFileName() ), $r->getStartLine() - 1, $r->getEndLine() - $r->getStartLine() + 1 ) );
			$out[ "fn:$f" ] = substr( sha1( $src ), 0, 16 );
		}
		foreach ( self::FILES as $file ) {
			$out[ "file:$file" ] = substr( sha1_file( $abspath . $file ), 0, 16 );
		}
		return $out;
	}

	/** @return list<string> human readable mismatches (empty = ok) */
	public static function verify( string $abspath, string $jsonPath ): array {
		if ( ! is_file( $jsonPath ) ) {
			return [ "no tripwire file at $jsonPath" ];
		}
		$want = json_decode( (string) file_get_contents( $jsonPath ), true ) ?: [];
		$have = self::compute( $abspath );
		$bad  = [];
		foreach ( $want + $have as $k => $_ ) {
			if ( ( $want[ $k ] ?? null ) !== ( $have[ $k ] ?? null ) ) {
				$bad[] = "$k: expected " . ( $want[ $k ] ?? '-' ) . ' got ' . ( $have[ $k ] ?? '-' );
			}
		}
		return $bad;
	}
}
