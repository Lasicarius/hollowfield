#!/bin/sh
# Deploys the current commit to Railway.
#
# Railway builds what the CLI uploads, so this uploads a clean export of HEAD rather
# than the working tree: nothing untracked or half-finished can ride along. The
# export gets two additions that are not in the repository:
#   .build-id      the client build id (commit plus timestamp), read by the Dockerfile
#   art-overlay/   the private art overlay, if ART_OVERLAY_DIR points at one
#
# Usage:
#   RAILWAY_PROJECT_ID=<id> RAILWAY_SERVICE=<name> sh deploy/railway-up.sh
# Optional: RAILWAY_ENVIRONMENT (default production), ART_OVERLAY_DIR, DEPLOY_DIR,
# ALLOW_UNPUSHED=1 (deploy a commit that is not on a remote yet).
# The two required values can also live in deploy/railway.local.env (git-ignored).
set -eu

ROOT=$(git rev-parse --show-toplevel)
[ -f "$ROOT/deploy/railway.local.env" ] && . "$ROOT/deploy/railway.local.env"

: "${RAILWAY_PROJECT_ID:?set RAILWAY_PROJECT_ID (see deploy/railway.local.env)}"
: "${RAILWAY_SERVICE:?set RAILWAY_SERVICE}"
: "${RAILWAY_ENVIRONMENT:=production}"

if ! git -C "$ROOT" diff --quiet HEAD --; then
    echo "There are uncommitted changes. Commit them first: only HEAD is deployed." >&2
    exit 1
fi

# The client that this deploys is handed to every visitor, so under the GPL its
# source has to be public: deploy only commits that are already on a remote.
if [ "${ALLOW_UNPUSHED:-0}" != "1" ] && [ -z "$(git -C "$ROOT" branch -r --contains HEAD 2>/dev/null)" ]; then
    echo "HEAD is not on any remote branch. Push it first (the deployed client's source must be public)," >&2
    echo "or set ALLOW_UNPUSHED=1 for a private test deployment that nobody else can reach." >&2
    exit 1
fi

SHA=$(git -C "$ROOT" rev-parse --short=8 HEAD)
BUILD_ID="$SHA-$(date +%s)"
OUT=${DEPLOY_DIR:-"$ROOT/../.deploy-export"}

rm -rf "$OUT"
mkdir -p "$OUT"
git -C "$ROOT" archive HEAD | tar -x -C "$OUT"
printf '%s\n' "$BUILD_ID" > "$OUT/.build-id"

if [ -n "${ART_OVERLAY_DIR:-}" ]; then
    if [ ! -d "$ART_OVERLAY_DIR" ]; then
        echo "ART_OVERLAY_DIR does not exist: $ART_OVERLAY_DIR" >&2
        exit 1
    fi
    cp -R "$ART_OVERLAY_DIR" "$OUT/art-overlay"
    echo "Art overlay: $(find "$OUT/art-overlay" -name '*.svg' | wc -l | tr -d ' ') sprites"
else
    echo "Art overlay: none (repository art only)"
fi

echo "Deploying $SHA as build $BUILD_ID to $RAILWAY_SERVICE ($RAILWAY_ENVIRONMENT)"
cd "$OUT"
# --no-gitignore: the export is already exactly what should be uploaded, and the
# overlay folder is listed in .gitignore.
exec railway up --ci --no-gitignore \
    --project "$RAILWAY_PROJECT_ID" --service "$RAILWAY_SERVICE" --environment "$RAILWAY_ENVIRONMENT"
