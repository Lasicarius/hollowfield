#!/bin/sh
# Deploys one commit, as one client build, to the service of every region.
#
#   RAILWAY_SERVICES="<web-facing service> <service> ..." sh deploy/railway-regions.sh
#
# Every region must serve the same client build, or a page from one region is
# told to update by another. This script exports the commit once, gives it one
# build id (<commit>-<unix seconds>) and uploads that export to each service in
# the order given, through deploy/railway-up.sh, which records each upload in
# deploy/deploys.log. Put first the service whose address players load the game
# from (the one WEB_URL points at): a page that is newer than a region's server
# is let in, a page that is older is told to reload, and the reload must find
# the new build. See docs/DEPLOY.md, "Regions".
#
# If the first upload fails nothing else is deployed. If a later one fails the
# rest still go out, and the script exits non-zero naming the failed services.
# Everything railway-up.sh reads (RAILWAY_PROJECT_ID, RAILWAY_ENVIRONMENT,
# ART_OVERLAY_DIR, DEPLOY_REF, DEPLOY_DIR, DEPLOY_RECORD, ALLOW_UNPUSHED) applies
# to every service; BUILD_ID reuses an id that is already live elsewhere.
set -eu

ROOT=$(git rev-parse --show-toplevel)
if [ -f "$ROOT/deploy/railway.local.env" ] && [ -z "${RAILWAY_SERVICES:-}" ]; then
    . "$ROOT/deploy/railway.local.env"
fi
: "${RAILWAY_SERVICES:?set RAILWAY_SERVICES to the services to deploy, the web-facing one first}"

REF=${DEPLOY_REF:-HEAD}
if ! COMMIT=$(git -C "$ROOT" rev-parse --verify --quiet "$REF^{commit}"); then
    echo "DEPLOY_REF is not a commit in this repository: $REF" >&2
    exit 1
fi
SHA=$(git -C "$ROOT" rev-parse --short=8 "$COMMIT")
BUILD_ID=${BUILD_ID:-"$SHA-$(date +%s)"}
export BUILD_ID

echo "Deploying $SHA as build $BUILD_ID to: $RAILWAY_SERVICES"
first=1
failed=""
for service in $RAILWAY_SERVICES; do
    status=0
    if [ "$first" = 1 ]; then
        RAILWAY_SERVICE="$service" sh "$ROOT/deploy/railway-up.sh" || status=$?
        if [ "$status" != 0 ]; then
            echo "The first service ($service) failed; nothing else was deployed" >&2
            exit "$status"
        fi
        first=0
    else
        RAILWAY_SERVICE="$service" DEPLOY_SKIP_EXPORT=1 sh "$ROOT/deploy/railway-up.sh" || status=$?
        if [ "$status" != 0 ]; then failed="$failed $service"; fi
    fi
done

if [ -n "$failed" ]; then
    # The whole command, with the same commit and the same art overlay: a retry
    # that left the overlay out would serve other art under the same build id
    quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
    again="DEPLOY_REF=$COMMIT BUILD_ID=$BUILD_ID"
    if [ -n "${ART_OVERLAY_DIR:-}" ]; then again="$again ART_OVERLAY_DIR=$(quote "$ART_OVERLAY_DIR")"; fi
    if [ -n "${RAILWAY_ENVIRONMENT:-}" ]; then again="$again RAILWAY_ENVIRONMENT=$(quote "$RAILWAY_ENVIRONMENT")"; fi
    again="$again RAILWAY_SERVICES=$(quote "${failed# }") sh deploy/railway-regions.sh"
    echo "Build $BUILD_ID did not reach:$failed." >&2
    echo "Deploy them again, from the repository's folder, with: $again" >&2
    exit 1
fi
echo "Build $BUILD_ID is on every service: $RAILWAY_SERVICES"
