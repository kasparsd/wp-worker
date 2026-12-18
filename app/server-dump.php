<?php
// Test-only: what does the SAPI put in $_SERVER / getenv for a request? (used to make the worker boot synthetic request faithful)
header( 'Content-Type: application/json' );
$s = $_SERVER;
ksort( $s );
echo json_encode( [ 'server' => $s, 'headers_list' => headers_list(), 'http_response_code' => http_response_code(), 'ob_level' => ob_get_level() ], JSON_PRETTY_PRINT );
