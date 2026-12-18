<?php
// -- users
$admin = get_user_by( 'login', 'admin' );
wp_update_user( [ 'ID' => $admin->ID, 'display_name' => 'Admin User' ] );
foreach ( [ 'sub1', 'sub2' ] as $i => $login ) {
	$id = wp_insert_user( [ 'user_login' => $login, 'user_pass' => 'pass-' . $login, 'user_email' => "$login@wp.test", 'role' => 'subscriber', 'display_name' => 'Subscriber ' . ( $i + 1 ) ] );
}
$author = wp_insert_user( [ 'user_login' => 'author1', 'user_pass' => 'pass-author1', 'user_email' => 'author1@wp.test', 'role' => 'author', 'display_name' => 'Author One' ] );

// -- taxonomy
$cats = []; foreach ( [ 'Alpha', 'Beta', 'Gamma' ] as $n ) { $cats[] = wp_insert_term( $n, 'category' )['term_id']; }
$tags = []; foreach ( [ 'red', 'green', 'blue' ] as $n ) { $tags[] = wp_insert_term( $n, 'post_tag' )['term_id']; }

// -- posts (30 => 3 pages at 10/page); deterministic dates
$ids = [];
for ( $i = 1; $i <= 30; $i++ ) {
	$d = gmdate( 'Y-m-d H:i:s', strtotime( '2024-01-01 12:00:00 UTC' ) + $i * 86400 );
	$body = "<!-- wp:paragraph -->\n<p>Post $i opening paragraph. The quick brown fox jumps over the lazy dog. needle-$i</p>\n<!-- /wp:paragraph -->\n\n"
		. "<!-- wp:heading -->\n<h2 class=\"wp-block-heading\">Heading for post $i</h2>\n<!-- /wp:heading -->\n\n"
		. "<!-- wp:list -->\n<ul class=\"wp-block-list\"><li>First item $i</li><li>Second item $i</li></ul>\n<!-- /wp:list -->\n\n"
		. "<!-- wp:quote -->\n<blockquote class=\"wp-block-quote\"><p>A quote in post $i.</p></blockquote>\n<!-- /wp:quote -->";
	$ids[] = wp_insert_post( [
		'post_title' => "Seed Post $i", 'post_name' => "seed-post-$i", 'post_content' => $body, 'post_excerpt' => "Excerpt $i",
		'post_status' => 'publish', 'post_author' => $author, 'post_date' => $d, 'post_date_gmt' => $d, 'post_modified' => $d, 'post_modified_gmt' => $d,
		'post_category' => [ $cats[ $i % 3 ] ], 'tags_input' => [ [ 'red', 'green', 'blue' ][ $i % 3 ] ],
	] );
}
foreach ( [ 'About', 'Contact' ] as $i => $t ) {
	wp_insert_post( [ 'post_type' => 'page', 'post_title' => $t, 'post_name' => strtolower( $t ), 'post_status' => 'publish', 'post_author' => $admin->ID,
		'post_content' => "<!-- wp:paragraph -->\n<p>$t page body.</p>\n<!-- /wp:paragraph -->", 'post_date' => '2024-01-01 10:00:00', 'post_date_gmt' => '2024-01-01 10:00:00' ] );
}
// a draft + a private post (must never leak to anonymous requests)
wp_insert_post( [ 'post_title' => 'Secret Draft', 'post_name' => 'secret-draft', 'post_content' => 'DRAFT-SECRET-TOKEN', 'post_status' => 'draft', 'post_author' => $admin->ID ] );
wp_insert_post( [ 'post_title' => 'Private Note', 'post_name' => 'private-note', 'post_content' => 'PRIVATE-SECRET-TOKEN', 'post_status' => 'private', 'post_author' => $admin->ID, 'post_date' => '2024-01-02 10:00:00', 'post_date_gmt' => '2024-01-02 10:00:00' ] );
// comments on the first 3 posts
foreach ( array_slice( $ids, 0, 3 ) as $pid ) {
	for ( $c = 1; $c <= 3; $c++ ) {
		wp_insert_comment( [ 'comment_post_ID' => $pid, 'comment_author' => "Commenter $c", 'comment_author_email' => "c$c@wp.test", 'comment_content' => "Comment $c on $pid", 'comment_approved' => 1, 'comment_date' => '2024-02-01 10:00:00', 'comment_date_gmt' => '2024-02-01 10:00:00' ] );
	}
}
update_option( 'posts_per_page', 10 );
update_option( 'blogdescription', 'Lab site' );
update_option( 'default_comment_status', 'open' );
echo "seeded " . count( $ids ) . " posts\n";
