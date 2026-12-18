# Pinned by digest. Code is baked in (no bind mounts) so macOS file-sharing never skews results.
ARG FRANKEN=dunglas/frankenphp@sha256:5eade7c40d35e579b42ac4d86f3d5c4448b45986ce1b19754cc8e352f92a9ad7
ARG PHPFPM=php@sha256:2e4963f0b9bad25218b0221be061d0e9be6351a3f05a0eb986098421a0c70817
ARG NGINX=nginx@sha256:552e7481ca93ffccd046aa658dbbed22caefbc09c66fa7cd247cbb90b8a5c609

FROM scratch AS code
COPY vendor/roots/wordpress-no-content/ /app/public/
COPY content/ /app/public/wp-content/
COPY app/wp-config.php /app/wp-config.php
COPY app/lab-hooks.php /app/public/wp-content/mu-plugins/lab-hooks.php
COPY app/probe.php /app/public/lab-probe.php
COPY app/boot-profile.php /app/public/lab-boot.php
COPY app/server-dump.php /app/public/lab-server.php

FROM ${FRANKEN} AS frankenphp
RUN install-php-extensions mysqli
COPY docker/php.ini /usr/local/etc/php/conf.d/zz-lab.ini
COPY --from=code /app /app
RUN mkdir -p /app/public/wp-content/uploads
COPY docker/Caddyfile.classic /etc/frankenphp/Caddyfile.classic
COPY docker/Caddyfile.worker /etc/frankenphp/Caddyfile.worker
COPY worker/ /app/worker/

# Worker image = classic image + uopz (needed to reset function-level static variables). Classic/FPM stay extension-free.
FROM frankenphp AS frankenphp-worker
COPY docker/uopz-build.sh /tmp/uopz-build.sh
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends autoconf make gcc libc-dev curl ca-certificates perl >/dev/null \
 && sh /tmp/uopz-build.sh && rm -rf /tmp/uopz* /tmp/u.tgz /var/lib/apt/lists/* \
 && echo "extension=uopz.so" > /usr/local/etc/php/conf.d/zz-uopz.ini
# Sampling profiler, only used by tools/profile.mjs (WP_WORKER_PROFILE=1); loaded but idle otherwise
RUN install-php-extensions excimer

FROM ${PHPFPM} AS fpm
RUN docker-php-ext-install mysqli opcache
COPY docker/php.ini /usr/local/etc/php/conf.d/zz-lab.ini
COPY docker/fpm-pool.conf /usr/local/etc/php-fpm.d/zz-lab.conf
COPY --from=code /app /app
RUN mkdir -p /app/public/wp-content/uploads

FROM ${NGINX} AS nginx
COPY docker/nginx.conf /etc/nginx/nginx.conf
COPY --from=code /app/public /app/public
