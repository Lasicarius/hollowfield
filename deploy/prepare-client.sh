#!/bin/bash
# Prepares a built client for the address it is served at. Run it after every
# client build and at every start; the container's entrypoint runs it at start.
#
#   PUBLIC_URL=https://play.example.com [WEB_URL=...] [REGIONS=...] [REGION_ID=...] \
#     [DISCORD_URL=https://...] bash deploy/prepare-client.sh [client/dist]
#
# It writes config.js, writes every built page from the page as built (the
# public address in, the noindex tag out on the released host, the
# configuration inline) and a gzip copy of each. The work is done by
# deploy/prepare-client.ts, which explains each step; this wrapper only finds
# Bun and the script. The pages as built are kept in .html-templates next to
# the folder together with their build id, so a new build is noticed by itself.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
exec bun "$here/prepare-client.ts" "$@"
