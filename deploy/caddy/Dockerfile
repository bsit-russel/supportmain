# Caddy with the DNS-challenge plug-in for Cloudflare, so the setup wizard can get real
# certificates without the server being reachable from the internet. More providers are one
# more --with line each.
FROM caddy:2-builder-alpine AS builder
RUN xcaddy build --with github.com/caddy-dns/cloudflare

FROM caddy:2-alpine
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
COPY entrypoint.sh /usr/local/bin/sm-entrypoint.sh
RUN chmod +x /usr/local/bin/sm-entrypoint.sh
RUN mkdir -p /run/caddy-admin
