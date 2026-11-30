#!/bin/sh
# Deploys the current commit (or DEPLOY_REF) to Railway.
#
# Railway builds what the CLI uploads, so this uploads a clean export of the commit
# rather than the working tree: nothing untracked or half-finished can ride along.
# The export gets two additions that are not in the repository:
#   .build-id      the client build id (commit plus timestamp), read by the Dockerfile
#   art-overlay/   the private art overlay, if ART_OVERLAY_DIR points at one
#
# Usage:
#   RAILWAY_PROJECT_ID=<id> RAILWAY_SERVICE=<name> sh deploy/railway-up.sh
# Optional: RAILWAY_ENVIRONMENT (default production), ART_OVERLAY_DIR, DEPLOY_DIR,
# ALLOW_UNPUSHED=1 (deploy a commit that is not on a remote yet),
# DEPLOY_REF=<commit, tag or branch> (deploy that commit instead of HEAD, for
# example to go back to an earlier build; the working tree is not touched),
# BUILD_ID=<id> (reuse a build id instead of stamping a new one, so several
# services serve one client build; it must start with the commit's short id),
# DEPLOY_SKIP_EXPORT=1 (upload the export already in DEPLOY_DIR, which must
# carry the same build id; deploy/railway-regions.sh uses it).
# The two required values can also live in deploy/railway.local.env (git-ignored).
#
# Every deploy appends one line to deploy/deploys.log (git-ignored; DEPLOY_RECORD
# names another file): UTC time, commit, build id, service and environment, how
# the upload ended, and which art overlay rode along ("overlay none" or
# "overlay <fingerprint of its files>"). It is the record of which commit each
# build id came from.
#
# A reused BUILD_ID must carry the same art as its first upload: the build id is
# all a client and a server compare, so a region with other art under the same
# id would never be noticed. When this file records earlier uploads of the id
# with another overlay (or with one where none is given now), the deploy is
# refused; ALLOW_OVERLAY_CHANGE=1 deploys anyway.
set -eu

ROOT=$(git rev-parse --show-toplevel)
# Values already in the environment win over the file
given_project=${RAILWAY_PROJECT_ID:-}
given_service=${RAILWAY_SERVICE:-}
if [ -f "$ROOT/deploy/railway.local.env" ]; then . "$ROOT/deploy/railway.local.env"; fi
if [ -n "$given_project" ]; then RAILWAY_PROJECT_ID=$given_project; fi
if [ -n "$given_service" ]; then RAILWAY_SERVICE=$given_service; fi

: "${RAILWAY_PROJECT_ID:?set RAILWAY_PROJECT_ID (see deploy/railway.local.env)}"
: "${RAILWAY_SERVICE:?set RAILWAY_SERVICE}"
: "${RAILWAY_ENVIRONMENT:=production}"

REF=${DEPLOY_REF:-HEAD}
if ! COMMIT=$(git -C "$ROOT" rev-parse --verify --quiet "$REF^{commit}"); then
    echo "DEPLOY_REF is not a commit in this repository: $REF" >&2
    exit 1
fi

if [ "$REF" = "HEAD" ] && ! git -C "$ROOT" diff --quiet HEAD --; then
    echo "There are uncommitted changes. Commit them first: only HEAD is deployed." >&2
    exit 1
fi

# The client that this deploys is handed to every visitor, so under the GPL its
# source has to be public: deploy only commits that are already on a remote.
if [ "${ALLOW_UNPUSHED:-0}" != "1" ] && [ -z "$(git -C "$ROOT" branch -r --contains "$COMMIT" 2>/dev/null)" ]; then
    echo "$REF is not on any remote branch. Push it first (the deployed client's source must be public)," >&2
    echo "or set ALLOW_UNPUSHED=1 for a private test deployment that nobody else can reach." >&2
    exit 1
fi

SHA=$(git -C "$ROOT" rev-parse --short=8 "$COMMIT")
REUSED_ID=${BUILD_ID:-}
if [ -n "${BUILD_ID:-}" ]; then
    # One build id across several services: the same commit, named the same way
    case "$BUILD_ID" in
        "$SHA"-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]) ;;
        *)
            echo "BUILD_ID must be $SHA-<unix seconds> (this commit's short id and the time of the first deploy); got $BUILD_ID" >&2
            exit 1
            ;;
    esac
else
    BUILD_ID="$SHA-$(date +%s)"
fi
OUT=${DEPLOY_DIR:-"$ROOT/../.deploy-export"}
RECORD=${DEPLOY_RECORD:-"$ROOT/deploy/deploys.log"}

# One line per deploy: time, commit, build id, target, outcome, overlay (tab-separated)
record() {
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$COMMIT" "$BUILD_ID" \
        "$RAILWAY_SERVICE/$RAILWAY_ENVIRONMENT" "$1" "overlay $OVERLAY" >> "$RECORD"
}

# A fingerprint of the overlay's files (their paths and contents), or "none"
overlay_fingerprint() {
    if [ ! -d "$1" ]; then echo none; return; fi
    (cd "$1" && find . -type f -print | LC_ALL=C sort | while IFS= read -r file; do
        printf '%s %s\n' "$file" "$(git -C "$ROOT" hash-object "$1/$file")"
    done) | git -C "$ROOT" hash-object --stdin | cut -c1-12
}

if [ "${DEPLOY_SKIP_EXPORT:-0}" = "1" ]; then
    if [ "$(cat "$OUT/.build-id" 2>/dev/null)" != "$BUILD_ID" ]; then
        echo "DEPLOY_SKIP_EXPORT=1 but $OUT does not hold build $BUILD_ID" >&2
        exit 1
    fi
    OVERLAY=$(cat "$OUT/.art-overlay" 2>/dev/null || echo none)
    echo "Reusing the export in $OUT (build $BUILD_ID, overlay $OVERLAY)"
else
    rm -rf "$OUT"
    mkdir -p "$OUT"
    git -C "$ROOT" archive "$COMMIT" | tar -x -C "$OUT"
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
    OVERLAY=$(overlay_fingerprint "$OUT/art-overlay")
    printf '%s\n' "$OVERLAY" > "$OUT/.art-overlay"

    # A reused id must come with the art its earlier uploads had
    if [ -n "$REUSED_ID" ] && [ "${ALLOW_OVERLAY_CHANGE:-0}" != "1" ] && [ -f "$RECORD" ]; then
        earlier=$(awk -F '\t' -v id="$BUILD_ID" '$3 == id && $6 ~ /^overlay / { print substr($6, 9) }' "$RECORD" | LC_ALL=C sort -u)
        if [ -n "$earlier" ] && [ "$earlier" != "$OVERLAY" ]; then
            echo "Build $BUILD_ID was uploaded before with art overlay $(echo $earlier), and this upload has overlay $OVERLAY." >&2
            echo "One build id must carry the same art everywhere: give the same ART_OVERLAY_DIR as the first upload" >&2
            echo "(or set ALLOW_OVERLAY_CHANGE=1 if the change is meant)." >&2
            exit 1
        fi
    fi
fi

echo "Deploying $SHA as build $BUILD_ID to $RAILWAY_SERVICE ($RAILWAY_ENVIRONMENT)"
cd "$OUT"
trap 'record "interrupted"; exit 130' INT TERM
# --no-gitignore: the export is already exactly what should be uploaded, and the
# overlay folder is listed in .gitignore.
status=0
railway up --ci --no-gitignore \
    --project "$RAILWAY_PROJECT_ID" --service "$RAILWAY_SERVICE" --environment "$RAILWAY_ENVIRONMENT" || status=$?
trap - INT TERM
if [ "$status" = 0 ]; then
    record "deployed"
    echo "Recorded in $RECORD: $SHA = build $BUILD_ID"
else
    record "failed (railway exit $status)"
    echo "railway up failed (exit $status); recorded in $RECORD" >&2
fi
exit "$status"
