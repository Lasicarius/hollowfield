#!/bin/bash
# Starts the game server and NGINX inside the container.
#
# Required:
#   PUBLIC_URL        the https address players use, e.g. https://staging.example.com
#                     (on Railway it defaults to the service's public domain)
# Optional:
#   PORT              port NGINX listens on (default 8080; most platforms set it)
#   ALLOWED_ORIGINS   comma-separated origins allowed to use the API and sockets
#                     (default: PUBLIC_URL only). Add native-shell origins here.
#   GAME_ADDRESS      WebSocket address template (default: PUBLIC_URL as wss + /game/<port>)
#   IDENTITY_SECRET   secret for player tokens (default: generated once into /data)
#   TRUST_PROXY       whose word to take for a player's address:
#                       0          nobody's: use the socket address (default)
#                       x-real-ip  the X-Real-IP header, on platforms whose edge
#                                  sets it (Railway does; the default there)
#                       xff-last   the last entry of X-Forwarded-For, for exactly
#                                  one trusted proxy in front
#   ALLOW_INSECURE    "1" to accept an http:// PUBLIC_URL (local testing only)
# Everything in docs/DEPLOY.md's settings table is passed through to the server.
set -euo pipefail

: "${PORT:=8080}"
if [ -z "${TRUST_PROXY:-}" ]; then
    # Railway's edge sets X-Real-IP to the client's address; elsewhere trust nothing
    if [ -n "${RAILWAY_PUBLIC_DOMAIN:-}" ]; then TRUST_PROXY=x-real-ip; else TRUST_PROXY=0; fi
fi

# Railway tells the container its public domain; use it when nothing else is set.
if [ -z "${PUBLIC_URL:-}" ] && [ -n "${RAILWAY_PUBLIC_DOMAIN:-}" ]; then
    PUBLIC_URL="https://$RAILWAY_PUBLIC_DOMAIN"
fi

if [ -z "${PUBLIC_URL:-}" ]; then
    echo "PUBLIC_URL is required, for example https://staging.example.com" >&2
    exit 1
fi
PUBLIC_URL="${PUBLIC_URL%/}"

case "$PUBLIC_URL" in
    https://*) ;;
    *)
        if [ "${ALLOW_INSECURE:-0}" != "1" ]; then
            echo "PUBLIC_URL must start with https://. iOS and Telegram refuse plain http and ws." >&2
            echo "Set ALLOW_INSECURE=1 only for a local test." >&2
            exit 1
        fi
        ;;
esac

export PUBLIC_URL
export GAME_ADDRESS="${GAME_ADDRESS:-${PUBLIC_URL/#http/ws}/game/<port>}"
export ALLOWED_ORIGINS="${ALLOWED_ORIGINS:-$PUBLIC_URL}"
export SERVER_HOSTNAME=127.0.0.1
export SERVER_PORT=8000

# Keep the identity secret across restarts and redeploys, or every stored
# player token stops verifying.
mkdir -p /data
if [ -z "${IDENTITY_SECRET:-}" ]; then
    if [ ! -s /data/identity.secret ]; then
        head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > /data/identity.secret
        chmod 600 /data/identity.secret
    fi
    IDENTITY_SECRET="$(cat /data/identity.secret)"
    export IDENTITY_SECRET
fi

# The client's runtime configuration: where its API is.
cat > /app/client/dist/config.js <<EOF
window.__GAME_CONFIG__ = Object.assign({ apiUrl: "$PUBLIC_URL", webUrl: "$PUBLIC_URL" }, window.__GAME_CONFIG__);
EOF

case "$TRUST_PROXY" in
    0)
        client_ip_map='map $remote_addr $client_ip { default $remote_addr; }'
        ;;
    x-real-ip)
        client_ip_map='map $http_x_real_ip $client_ip { default $http_x_real_ip; "" $remote_addr; }'
        ;;
    xff-last)
        client_ip_map='map $http_x_forwarded_for $client_ip { default $remote_addr; "~(?<last>[^,\s]+)\s*$" $last; }'
        ;;
    *)
        echo "TRUST_PROXY must be 0, x-real-ip or xff-last (got \"$TRUST_PROXY\")" >&2
        exit 1
        ;;
esac
template="$(cat "${NGINX_TEMPLATE:-/app/deploy/nginx.conf.template}")"
template="${template//__PORT__/$PORT}"
template="${template//__CLIENT_IP_MAP__/$client_ip_map}"
printf '%s\n' "$template" > "${NGINX_CONF:-/etc/nginx/nginx.conf}"
nginx -t -c "${NGINX_CONF:-/etc/nginx/nginx.conf}"

echo "Public URL:      $PUBLIC_URL"
echo "Game sockets:    $GAME_ADDRESS"
echo "Allowed origins: $ALLOWED_ORIGINS"
echo "Player address:  $TRUST_PROXY"
echo "Client build:    $(tr -d '\n ' < /app/client/dist/build.json)"

cd /app/server
bun src/server.ts &
server_pid=$!

nginx -c "${NGINX_CONF:-/etc/nginx/nginx.conf}" -g 'daemon off;' &
nginx_pid=$!

stop() {
    kill -TERM "$server_pid" "$nginx_pid" 2>/dev/null || true
}
trap stop TERM INT

# If either process exits, stop the other and exit, so the platform restarts the container
status=0
wait -n "$server_pid" "$nginx_pid" || status=$?
stop
wait || true
exit "$status"
