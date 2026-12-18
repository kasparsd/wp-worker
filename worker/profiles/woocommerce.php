<?php
/**
 * Worker profile for WooCommerce. A profile is only needed where a plugin derives REQUEST state inside `init`: the worker runs `init`
 * once at boot (anonymous, no cookies), so that state would be frozen. Loaded only while the plugin is active.
 *
 * What WooCommerce does in `init` (class-woocommerce.php:1058, wc_load_cart): builds WC()->session (reads the session cookie),
 * WC()->customer and WC()->cart. Without this replay a shopper's cart is empty on the next request.
 */

return [
	'plugin' => 'woocommerce/woocommerce.php',
	// Callables run on every request, after the generic restore and before `wp_loaded` fires (the order classic uses: init, then wp_loaded).
	'replay' => [
		static function (): void {
			$wc = WC();
			if ( ! $wc->session && ! $wc->customer && ! $wc->cart ) {
				return; // nothing was built at boot (the rest pool: is_request('frontend') was false): WooCommerce loads the cart lazily per route, as in classic
			}
			// the boot-time session/customer/cart registered hooks (wp_loaded, shutdown, ...): drop them or the stale objects keep acting
			\WpWorker\Profiles::unhookObjectsOf( ...array_filter( [ $wc->session, $wc->customer, $wc->cart ] ) );
			$wc->session  = null;
			$wc->customer = null;
			$wc->cart     = null;
			wc_load_cart(); // new session handler (reads THIS request's cookie), customer and cart
		},
		// AssetsController::register_assets() (src/Blocks/AssetsController.php:111) runs at init and bakes wp_create_nonce( 'wc_store_api' ) and
		// time() into an inline script of 'wc-blocks-middleware'. At boot that was the anonymous visitor and the boot time.
		static function (): void {
			$dep = $GLOBALS['wp_scripts']->registered['wc-blocks-middleware'] ?? null;
			foreach ( $dep->extra['before'] ?? [] as $i => $js ) {
				if ( is_string( $js ) && str_contains( $js, 'wcBlocksMiddlewareConfig' ) ) {
					$js = preg_replace( "/(storeApiNonce: ')[^']*/", '${1}' . esc_js( wp_create_nonce( 'wc_store_api' ) ), $js );
					$dep->extra['before'][ $i ] = preg_replace( "/(wcStoreApiNonceTimestamp: ')[^']*/", '${1}' . esc_js( time() ), $js );
				}
			}
		},
		// Features::__construct() (class-features.php:171) decides ONCE, at init, whether to load the WC Admin features, and one of its
		// conditions is current_user_can( 'manage_woocommerce' ) (so a shop manager sees the coming-soon banner on the front end).
		// At boot the visitor is anonymous, so that never happened. hook-diff.mjs showed 84 hooks missing for the admin identity only.
		static function (): void {
			if ( ! current_user_can( 'manage_woocommerce' ) ) {
				return;
			}
			\WpWorker\Profiles::catchUp( 'init', static function (): void {
				new \Automattic\WooCommerce\Admin\Features\Features(); // its own hooks (init:4 is skipped below: we call load_features() directly)
				wc_get_container()->get( \Automattic\WooCommerce\Internal\ComingSoon\ComingSoonAdminBarBadge::class )->init_hooks(); // admin-bar badge + CSS
				\Automattic\WooCommerce\Admin\Features\Features::load_features();
			} );
		},
	],
];
