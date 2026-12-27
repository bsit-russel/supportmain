#!/bin/sh
# Starts from the configuration the setup wizard last applied (kept on the certs volume), or
# from the static Caddyfile (built from .env) if the wizard has never applied anything.
# To go back to the static file, delete it from the API container:
#   docker compose exec api rm /data/certs/Caddyfile   (then restart caddy)
if [ -f /certs/Caddyfile ]; then
  exec caddy run --config /certs/Caddyfile --adapter caddyfile
fi
exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
