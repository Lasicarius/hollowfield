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
#   DISCORD_URL       an https:// community link, written into the client's
#                     config.js as discordUrl (nothing is written otherwise)
#   ANALYTICS_DB      analytics database (default /data/analytics.db; "off" for none)
#   STATS_SECRET      password of the stats page (unset: no stats page)
#   LOG_RETENTION_DAYS  days match logs and analytics are kept (default 90)
#   WATCHDOG          "off" to run without the health watchdog (deploy/watchdog.ts)
# Everything in docs/DEPLOY.md's settings table is passed through to the server.
#
# Exit status: when the platform stops the container (SIGTERM or SIGINT), 0.
# When the server or NGINX exits on its own, the container exits too, with that
# status, or 1 if it was 0, so a restart policy that acts on failures acts.
#
# APP_DIR (default /app) and DATA_DIR (default /data) exist so the script can be
# tried outside the image.
set -euo pipefail
shopt -u patsub_replacement 2>/dev/null || true

APP_DIR="${APP_DIR:-/app}"
DATA_DIR="${DATA_DIR:-/data}"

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

# Everything written into a file below is checked first, so that no variable can
# carry script or markup into the client: an address is a scheme, a host name
# and an optional port, nothing else (no quotes, angle brackets, spaces or path)
origin_pattern='^https?://[A-Za-z0-9][A-Za-z0-9.-]{0,252}(:[0-9]{1,5})?$'
if ! [[ "$PUBLIC_URL" =~ $origin_pattern ]]; then
    echo "PUBLIC_URL must be a plain address such as https://staging.example.com (scheme, host, optional port, no path)" >&2
    exit 1
fi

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
mkdir -p "$DATA_DIR"
if [ -z "${IDENTITY_SECRET:-}" ]; then
    if [ ! -s "$DATA_DIR/identity.secret" ]; then
        head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$DATA_DIR/identity.secret"
        chmod 600 "$DATA_DIR/identity.secret"
    fi
    IDENTITY_SECRET="$(cat "$DATA_DIR/identity.secret")"
    export IDENTITY_SECRET
fi

# Analytics, the stats page and how long logs are kept (read by the server)
if [ -z "${ANALYTICS_DB+set}" ]; then ANALYTICS_DB="$DATA_DIR/analytics.db"; fi
if [ "$ANALYTICS_DB" = "off" ] || [ -z "$ANALYTICS_DB" ]; then
    unset ANALYTICS_DB
else
    export ANALYTICS_DB
fi
if [ -n "${STATS_SECRET:-}" ]; then export STATS_SECRET; fi
if [ -n "${LOG_RETENTION_DAYS:-}" ]; then
    if [[ "$LOG_RETENTION_DAYS" =~ ^[0-9]{1,5}$ ]] && [ "$LOG_RETENTION_DAYS" -ge 1 ]; then
        export LOG_RETENTION_DAYS
    else
        echo "LOG_RETENTION_DAYS must be a whole number of days; ignored (the server keeps 90)" >&2
        unset LOG_RETENTION_DAYS
    fi
fi

dist="$APP_DIR/client/dist"

# The client's runtime configuration: where its API is, and the community link
# when one is set. DISCORD_URL must be https with a host and at most a plain path.
discord_entry=""
if [ -n "${DISCORD_URL:-}" ]; then
    discord_pattern='^https://[A-Za-z0-9][A-Za-z0-9.-]{0,252}(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]{0,200})?$'
    if [[ "$DISCORD_URL" =~ $discord_pattern ]]; then
        discord_entry=", discordUrl: \"$DISCORD_URL\""
    else
        echo "DISCORD_URL is not a plain https:// address; the Discord link is left out" >&2
    fi
fi
cat > "$dist/config.js" <<EOF
window.__GAME_CONFIG__ = Object.assign({ apiUrl: "$PUBLIC_URL", webUrl: "$PUBLIC_URL"$discord_entry }, window.__GAME_CONFIG__);
EOF

# Every built page asks search engines not to index it. Only the released site
# may drop that: the build writes the released host (lower case, no scheme, port
# or path) into release-host.txt, empty while none is set. When it is the host
# of PUBLIC_URL, the tag is removed below; anywhere else, or without the file,
# it stays.
robots_tag='<meta name="robots" content="noindex">'
release_host=""
if [ -f "$dist/release-host.txt" ]; then
    release_host="$(head -n 1 "$dist/release-host.txt" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
fi
public_host="${PUBLIC_URL#*://}"
public_host="$(printf '%s' "${public_host%%:*}" | tr '[:upper:]' '[:lower:]')"
if [ -n "$release_host" ] && [ "$release_host" = "$public_host" ]; then indexed=1; else indexed=0; fi

# Built pages may name their own address as __PUBLIC_URL__ (canonical links,
# share cards); put the real one in, and drop the noindex tag on the released
# site. The pages as built are kept aside on the first start, so a later start,
# with another address or on another host, starts from them again.
templates="$APP_DIR/client/.html-templates"
while IFS= read -r -d '' page; do
    relative="${page#"$dist"/}"
    template="$templates/$relative"
    if [ ! -f "$template" ]; then
        grep -qF -e "__PUBLIC_URL__" -e "$robots_tag" "$page" || continue
        mkdir -p "$(dirname "$template")"
        cp "$page" "$template"
    fi
    content="$(cat "$template"; printf x)"
    content="${content%x}"
    content="${content//__PUBLIC_URL__/$PUBLIC_URL}"
    if [ "$indexed" = 1 ]; then content="${content//"$robots_tag"/}"; fi
    printf '%s' "$content" > "$page"
done < <(find "$dist" -name '*.html' -type f -print0)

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
template="$(cat "${NGINX_TEMPLATE:-$APP_DIR/deploy/nginx.conf.template}")"
template="${template//__PORT__/$PORT}"
template="${template//__CLIENT_IP_MAP__/$client_ip_map}"
printf '%s\n' "$template" > "${NGINX_CONF:-/etc/nginx/nginx.conf}"
nginx -t -c "${NGINX_CONF:-/etc/nginx/nginx.conf}"

echo "Public URL:      $PUBLIC_URL"
echo "Game sockets:    $GAME_ADDRESS"
echo "Allowed origins: $ALLOWED_ORIGINS"
echo "Player address:  $TRUST_PROXY"
echo "Client build:    $(tr -d '\n ' < "$dist/build.json")"
echo "Discord link:    $([ -n "$discord_entry" ] && echo "$DISCORD_URL" || echo none)"
echo "Analytics:       ${ANALYTICS_DB:-off}"
echo "Indexing:        $([ "$indexed" = 1 ] && echo "allowed ($public_host is the released host)" || echo "off (pages keep noindex)")"

cd "$APP_DIR/server"
bun src/server.ts &
server_pid=$!

nginx -c "${NGINX_CONF:-/etc/nginx/nginx.conf}" -g 'daemon off;' &
nginx_pid=$!

# Ends the server when its health check keeps failing (it then exits below)
watchdog_pid=""
if [ "${WATCHDOG:-on}" != "off" ]; then
    SERVER_PID="$server_pid" bun "$APP_DIR/deploy/watchdog.ts" &
    watchdog_pid=$!
fi

stopping=0
stop() {
    stopping=1
    kill -TERM "$server_pid" "$nginx_pid" $watchdog_pid 2>/dev/null || true
}
trap stop TERM INT

# Wait until either process exits, or until the platform asks the container to
# stop. Bash reaps a child as soon as it ends, so kill -0 then fails.
while [ "$stopping" = 0 ] && kill -0 "$server_pid" 2>/dev/null && kill -0 "$nginx_pid" 2>/dev/null; do
    sleep 1 &
    wait $! || true
done

status=0
if [ "$stopping" = 0 ]; then
    # Nobody asked for this exit: report a failure even if the process said 0
    if ! kill -0 "$server_pid" 2>/dev/null; then
        wait "$server_pid" || status=$?
        echo "The game server exited on its own (status $status); stopping the container" >&2
    else
        wait "$nginx_pid" || status=$?
        echo "NGINX exited on its own (status $status); stopping the container" >&2
    fi
    if [ "$status" = 0 ]; then status=1; fi
    trap - TERM INT
    kill -TERM "$server_pid" "$nginx_pid" $watchdog_pid 2>/dev/null || true
fi
wait || true
exit "$status"
