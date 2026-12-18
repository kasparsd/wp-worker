<?php
/**
 * Deterministic WooCommerce store seed. Run with `wp eval-file` after `wp plugin activate woocommerce`
 * on top of the core seed (tools/php/seed.php). Same data every time: fixed names, SKUs, prices, dates.
 */

$out = [];

// ---- store settings: open for business, guest checkout, cash on delivery, flat-rate shipping, no tax
foreach ( [
	'woocommerce_coming_soon'                  => 'no',
	'woocommerce_store_pages_only'             => 'no',
	'woocommerce_allow_tracking'               => 'no',
	'woocommerce_default_country'              => 'US:CA',
	'woocommerce_store_address'                => '1 Lab Street',
	'woocommerce_store_city'                   => 'San Francisco',
	'woocommerce_store_postcode'               => '94103',
	'woocommerce_currency'                     => 'USD',
	'woocommerce_calc_taxes'                   => 'no',
	'woocommerce_enable_guest_checkout'        => 'yes',
	'woocommerce_enable_checkout_login_reminder' => 'yes',
	'woocommerce_manage_stock'                 => 'yes',
	'woocommerce_task_list_hidden'             => 'yes',
	'woocommerce_task_list_complete'           => 'yes',
	'woocommerce_onboarding_profile'           => [ 'skipped' => true ],
	'woocommerce_cod_settings'                 => [ 'enabled' => 'yes', 'title' => 'Cash on delivery', 'description' => 'Pay on delivery.', 'enable_for_methods' => [], 'enable_for_virtual' => 'yes' ],
] as $k => $v ) {
	update_option( $k, $v );
}
if ( class_exists( 'WC_Install' ) ) {
	WC_Install::create_pages();
}

$zone = new WC_Shipping_Zone();
$zone->set_zone_name( 'Everywhere' );
$zone->save();
$iid = $zone->add_shipping_method( 'flat_rate' );
update_option( "woocommerce_flat_rate_{$iid}_settings", [ 'title' => 'Flat rate', 'tax_status' => 'none', 'cost' => '5.00' ] );

// ---- categories
$cats = [];
foreach ( [ 'Clothing', 'Accessories', 'Music' ] as $name ) {
	$t = wp_insert_term( $name, 'product_cat' );
	$cats[] = (int) $t['term_id'];
}

// ---- 24 simple products (fixed prices; every 5th on sale; every 7th featured)
$ids = [];
for ( $i = 1; $i <= 24; $i++ ) {
	$p = new WC_Product_Simple();
	$p->set_name( sprintf( 'Lab Product %02d', $i ) );
	$p->set_slug( sprintf( 'lab-product-%02d', $i ) );
	$p->set_sku( sprintf( 'SKU-%02d', $i ) );
	$p->set_regular_price( (string) ( 10 + $i ) );
	if ( 0 === $i % 5 ) {
		$p->set_sale_price( (string) ( 8 + $i ) );
	}
	$p->set_featured( 0 === $i % 7 );
	$p->set_manage_stock( true );
	$p->set_stock_quantity( 1000 );
	$p->set_short_description( "Short description for product $i. widget-$i" );
	$p->set_description( "<p>Long description for product $i. The quick brown fox. widget-$i</p>" );
	$p->set_category_ids( [ $cats[ $i % 3 ] ] );
	$p->set_status( 'publish' );
	$p->set_date_created( '2024-02-' . sprintf( '%02d', ( $i % 27 ) + 1 ) . ' 12:00:00' );
	$ids[ $i ] = $p->save();
}
// make sure the post_date is the fixed one (save() may stamp "now")
foreach ( $ids as $i => $id ) {
	wp_update_post( [ 'ID' => $id, 'post_date' => '2024-02-' . sprintf( '%02d', ( $i % 27 ) + 1 ) . ' 12:00:00', 'post_date_gmt' => '2024-02-' . sprintf( '%02d', ( $i % 27 ) + 1 ) . ' 12:00:00', 'post_modified' => '2024-03-01 12:00:00', 'post_modified_gmt' => '2024-03-01 12:00:00' ] );
}

// ---- 2 variable products (Size S/M/L)
$variable = [];
foreach ( [ 1 => 'Lab Shirt', 2 => 'Lab Hoodie' ] as $n => $title ) {
	$attr = new WC_Product_Attribute();
	$attr->set_name( 'Size' );
	$attr->set_options( [ 'S', 'M', 'L' ] );
	$attr->set_visible( true );
	$attr->set_variation( true );
	$v = new WC_Product_Variable();
	$v->set_name( $title );
	$v->set_slug( sanitize_title( $title ) );
	$v->set_sku( "VAR-$n" );
	$v->set_attributes( [ $attr ] );
	$v->set_category_ids( [ $cats[0] ] );
	$v->set_status( 'publish' );
	$vid = $v->save();
	foreach ( [ 'S' => 20, 'M' => 22, 'L' => 24 ] as $size => $price ) {
		$var = new WC_Product_Variation();
		$var->set_parent_id( $vid );
		$var->set_attributes( [ 'size' => $size ] );
		$var->set_regular_price( (string) ( $price + $n ) );
		$var->set_manage_stock( true );
		$var->set_stock_quantity( 1000 );
		$var->set_sku( "VAR-$n-$size" );
		$var->save();
	}
	WC_Product_Variable::sync( $vid );
	$variable[ $n ] = $vid;
}

// ---- customers
$customers = [];
foreach ( [ 'customer1' => 'Carla Customer', 'customer2' => 'Dmitri Customer' ] as $login => $display ) {
	$uid = wp_insert_user( [ 'user_login' => $login, 'user_pass' => "pass-$login", 'user_email' => "$login@wp.test", 'display_name' => $display, 'first_name' => explode( ' ', $display )[0], 'last_name' => 'Customer', 'role' => 'customer' ] );
	$c = new WC_Customer( $uid );
	$c->set_billing_first_name( explode( ' ', $display )[0] );
	$c->set_billing_last_name( 'Customer' );
	$c->set_billing_address_1( "$login Road 1" );
	$c->set_billing_city( 'San Francisco' );
	$c->set_billing_postcode( '94103' );
	$c->set_billing_state( 'CA' );
	$c->set_billing_country( 'US' );
	$c->set_billing_email( "$login@wp.test" );
	$c->set_shipping_first_name( explode( ' ', $display )[0] );
	$c->set_shipping_last_name( 'Customer' );
	$c->set_shipping_address_1( "$login Road 1" );
	$c->set_shipping_city( 'San Francisco' );
	$c->set_shipping_postcode( '94103' );
	$c->set_shipping_state( 'CA' );
	$c->set_shipping_country( 'US' );
	$c->save();
	$customers[ $login ] = $uid;
}

// ---- coupon
$cp = new WC_Coupon();
$cp->set_code( 'SAVE10' );
$cp->set_discount_type( 'percent' );
$cp->set_amount( '10' );
$cp->save();

// ---- 3 historic completed orders for customer1 (fixed dates)
foreach ( [ 3, 8, 13 ] as $k => $pi ) {
	$o = wc_create_order( [ 'customer_id' => $customers['customer1'] ] );
	$o->add_product( wc_get_product( $ids[ $pi ] ), 2 );
	$o->set_address( [ 'first_name' => 'Carla', 'last_name' => 'Customer', 'address_1' => 'customer1 Road 1', 'city' => 'San Francisco', 'postcode' => '94103', 'state' => 'CA', 'country' => 'US', 'email' => 'customer1@wp.test' ], 'billing' );
	$o->set_payment_method( 'cod' );
	$o->calculate_totals();
	$o->set_status( 'completed' );
	$o->set_date_created( '2024-03-0' . ( $k + 1 ) . ' 10:00:00' );
	$o->save();
}

// WooCommerce records theme support on the first NON-CLI request and then queues a rewrite flush. Do both here so a freshly
// booted worker sees a database that is already settled (otherwise the first request after every boot drifts rewrite_rules).
update_option( 'current_theme_supports_woocommerce', 'yes' );
update_option( 'woocommerce_queue_flush_rewrite_rules', 'no' );
flush_rewrite_rules( true );
$out['products'] = array_values( $ids );
$out['variable'] = array_values( $variable );
$out['customers'] = $customers;
$out['pages'] = array_map( 'wc_get_page_id', [ 'shop', 'cart', 'checkout', 'myaccount' ] );
echo wp_json_encode( $out ), "\n";
