<?php
/**
 * Lab only (must-use plugin, inert unless LAB_HOOKS=1 and ?__lab_hooks=1): dump every registered hook at template_redirect.
 * tools/hook-diff.mjs compares the dump from classic FrankenPHP with the worker's, per identity and URL: a hook that classic has and the
 * worker lacks was registered at `init` conditionally on the user/request, which the worker ran once at boot as an anonymous visitor.
 */

if ( getenv( 'LAB_HOOKS' ) ) {
	add_action(
		'template_redirect',
		static function () {
			if ( empty( $_GET['__lab_hooks'] ) ) {
				return;
			}
			$out = [];
			foreach ( $GLOBALS['wp_filter'] as $name => $hook ) {
				foreach ( $hook->callbacks as $priority => $cbs ) {
					foreach ( $cbs as $cb ) {
						$f = $cb['function'];
						if ( is_string( $f ) ) {
							$id = $f;
						} elseif ( is_array( $f ) ) {
							$id = ( is_object( $f[0] ) ? get_class( $f[0] ) : $f[0] ) . '::' . $f[1];
						} elseif ( $f instanceof Closure ) {
							$r  = new ReflectionFunction( $f );
							$id = 'closure@' . str_replace( ABSPATH, '', (string) $r->getFileName() ) . ':' . $r->getStartLine();
						} else {
							$id = get_debug_type( $f );
						}
						$out[ "$name|$priority|$id" ] = true;
					}
				}
			}
			$keys = array_keys( $out );
			sort( $keys );
			wp_send_json( $keys );
		},
		PHP_INT_MIN
	);
}
