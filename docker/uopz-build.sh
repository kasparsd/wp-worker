#!/bin/sh
# Build a "light" uopz 7.1.1 for PHP 8.4.
#  * Upstream still references the ZEND_EXIT opcode, which PHP 8.4 removed -> drop that handler.
#  * Upstream installs VM opcode handlers + a zend_execute_internal hook in MINIT and weakens opcache's optimiser in
#    RINIT. That made every PHP request ~70% slower in our measurements. We only need the function-table / static-variable
#    API (uopz_set_static, uopz_add_function, uopz_del_function), which works without any of that, so all of it is skipped.
set -eu
cd /tmp
curl -fsSL https://pecl.php.net/get/uopz-7.1.1.tgz -o u.tgz
tar xzf u.tgz && cd uopz-7.1.1
sed -i '/UOPZ_HANDLER_DECL(ZEND_EXIT/d' src/handlers.c
perl -0pi -e 's/\t\tcase ZEND_EXIT:\n\t\t\tzend = zend_vm_exit;\n\t\tbreak;\n//' src/handlers.c
# MINIT / MSHUTDOWN: no handlers, no executor hooks
perl -0pi -e 's/\tuopz_executors_init\(\);\n\tuopz_handlers_init\(\);\n//; s/\tuopz_handlers_shutdown\(\);\n\tuopz_executors_shutdown\(\);\n//' uopz.c
# RINIT: do nothing per request (keeps opcache optimisation level untouched)
perl -0pi -e 's/(static PHP_RINIT_FUNCTION\(uopz\)\n\{\n\tzend_class_entry \*ce = NULL;\n\tzend_string \*spl;\n\n#ifdef ZTS\n\tZEND_TSRMLS_CACHE_UPDATE\(\);\n#endif\n)/$1\n\treturn SUCCESS; \/* light build *\/\n/' uopz.c
# RSHUTDOWN: nothing was initialised per request, so nothing to tear down
perl -0pi -e 's/(static PHP_RSHUTDOWN_FUNCTION\(uopz\)\n\{\n)/$1\treturn SUCCESS; \/* light build *\/\n/' uopz.c
# Extra API for the worker: forget a path in EG(included_files) so the next require_once loads it again
perl -0pi -e 's/(static const zend_function_entry uopz_functions\[\] = \{)/PHP_FUNCTION(uopz_forget_include)\n{\n\tzend_string *path, *resolved;\n\tif (zend_parse_parameters(ZEND_NUM_ARGS(), "S", &path) == FAILURE) {\n\t\treturn;\n\t}\n\tresolved = zend_resolve_path(path);\n\tif (!resolved) {\n\t\tRETURN_FALSE;\n\t}\n\tRETVAL_BOOL(zend_hash_del(&EG(included_files), resolved) == SUCCESS);\n\tzend_string_release(resolved);\n}\n\n$1\n\tUOPZ_FE(uopz_forget_include)/' uopz.c
grep -c "light build" uopz.c
grep -c "uopz_forget_include" uopz.c
phpize >/dev/null && ./configure >/dev/null && make -j"$(nproc)" >/dev/null
cp modules/uopz.so "$(php -r 'echo ini_get("extension_dir");')/uopz.so"
