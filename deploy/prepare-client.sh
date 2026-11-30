#!/bin/bash
# Prepares a built client for the address it is served at. Run it after every
# client build and at every start; the container's entrypoint runs it at start.
#
#   PUBLIC_URL=https://play.example.com [DISCORD_URL=https://...] bash deploy/prepare-client.sh [client/dist]
#
# It writes config.js (where the API is, and the community link when one is
# set), puts PUBLIC_URL in for the __PUBLIC_URL__ token in the built pages
# (canonical links, share cards), and removes the noindex robots tag from every
# page when the build's release-host.txt names the host of PUBLIC_URL (the
# released site); anywhere else the tag stays. The pages as built are kept aside
# in .html-templates next to the folder on the first run, so a later run, with
# another address or on another host, starts from them again.
set -euo pipefail
shopt -u patsub_replacement 2>/dev/null || true

dist="${1:-$(cd "$(dirname "$0")/.." && pwd)/client/dist}"
dist="${dist%/}"
if [ ! -d "$dist" ]; then
    echo "No built client at $dist" >&2
    exit 1
fi

PUBLIC_URL="${PUBLIC_URL:-}"
PUBLIC_URL="${PUBLIC_URL%/}"
# Everything written into a file below is checked first, so that no variable can
# carry script or markup into the client: an address is a scheme, a host name
# and an optional port, nothing else (no quotes, angle brackets, spaces or path)
origin_pattern='^https?://[A-Za-z0-9][A-Za-z0-9.-]{0,252}(:[0-9]{1,5})?$'
if ! [[ "$PUBLIC_URL" =~ $origin_pattern ]]; then
    echo "PUBLIC_URL must be a plain address such as https://play.example.com (scheme, host, optional port, no path)" >&2
    exit 1
fi

# The client's runtime configuration. DISCORD_URL must be https with a host and
# at most a plain path.
discord_entry=""
if [ -n "${DISCORD_URL:-}" ]; then
    discord_pattern='^https://[A-Za-z0-9][A-Za-z0-9.-]{0,252}(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]{0,200})?$'
    if [[ "$DISCORD_URL" =~ $discord_pattern ]]; then
        discord_entry=", discordUrl: \"$DISCORD_URL\""
    else
        echo "DISCORD_URL is not a plain https:// address; the Discord link is left out" >&2
    fi
fi
cat > "$dist/config.js" <<CONFIG
window.__GAME_CONFIG__ = Object.assign({ apiUrl: "$PUBLIC_URL", webUrl: "$PUBLIC_URL"$discord_entry }, window.__GAME_CONFIG__);
CONFIG

# Every built page asks search engines not to index it. The build writes the
# released host (lower case, no scheme, port or path) into release-host.txt,
# empty while none is set; only there is the tag removed.
robots_tag='<meta name="robots" content="noindex">'
release_host=""
if [ -f "$dist/release-host.txt" ]; then
    release_host="$(head -n 1 "$dist/release-host.txt" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
fi
public_host="${PUBLIC_URL#*://}"
public_host="$(printf '%s' "${public_host%%:*}" | tr '[:upper:]' '[:lower:]')"
if [ -n "$release_host" ] && [ "$release_host" = "$public_host" ]; then indexed=1; else indexed=0; fi

templates="$(dirname "$dist")/.html-templates"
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

echo "Discord link:    $([ -n "$discord_entry" ] && echo "$DISCORD_URL" || echo none)"
echo "Indexing:        $([ "$indexed" = 1 ] && echo "allowed ($public_host is the released host)" || echo "off (pages keep noindex)")"
