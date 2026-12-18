<?php
// Run with: wp eval-file /lab/php/tripwire-gen.php  (WordPress is loaded). Prints the tripwire JSON.
require '/lab/worker/tripwire.php';
echo wp_json_encode( \WpWorker\Tripwire::compute( ABSPATH ), JSON_PRETTY_PRINT ), "\n";
