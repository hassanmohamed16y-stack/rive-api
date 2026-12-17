#!/usr/bin/env bash
# B10: put ONE repo back on an earlier commit and rebuild, without update.sh (which always pulls main).
#   bash deploy/rollback.sh rive-store <commit-or-tag>      # detached checkout of that commit, rebuild, restart
#   bash deploy/rollback.sh rive-store --forward            # back to main (then update.sh works again)
#   bash deploy/rollback.sh rive-store <ref> --dry-run      # show what would happen, change nothing
# While a repo is on a detached commit, update.sh stops at that repo ("not currently on a branch") instead of silently
# moving it forward: that is on purpose. The database is NOT rolled back here: see docs/OPERATIONS_RUNBOOK.md section 3
# (code first, then prisma/rollback/<name>.down.sql if the newer schema must go).
set -euo pipefail
BASE=${RIVE_BASE:-/opt/rive}
REPO=${1:-}; REF=${2:-}; DRY=0
for a in "$@"; do [ "$a" = "--dry-run" ] && DRY=1; done
case "$REPO" in rive-backend|rive-admin|rive-store) ;; *) echo "usage: rollback.sh rive-backend|rive-admin|rive-store <commit|--forward> [--dry-run]" >&2; exit 64 ;; esac
[ -n "$REF" ] && [ "$REF" != "--dry-run" ] || { echo "give a commit/tag, or --forward" >&2; exit 64; }
DIR="$BASE/$REPO"
[ -d "$DIR/.git" ] || { echo "no checkout at $DIR" >&2; exit 66; }
run() { if [ "$DRY" = 1 ]; then echo "DRY-RUN: $*"; else "$@"; fi; }

if [ -n "$(git -C "$DIR" status --porcelain --untracked-files=no)" ]; then
  echo "refusing: $DIR has uncommitted changes (they would be lost or mixed in)" >&2; exit 65
fi
BEFORE=$(git -C "$DIR" rev-parse --short HEAD)
if [ "$REF" = "--forward" ]; then
  run git -C "$DIR" checkout -q main
  run git -C "$DIR" pull -q --ff-only origin main
else
  case "$REF" in -*|*[!A-Za-z0-9._/-]*) echo "bad ref" >&2; exit 64 ;; esac
  git -C "$DIR" rev-parse --verify -q "$REF^{commit}" >/dev/null || { echo "unknown commit/tag: $REF (git fetch first?)" >&2; exit 65; }
  run git -C "$DIR" checkout -q --detach "$REF"
fi
echo "==> $REPO: $BEFORE -> $( [ "$DRY" = 1 ] && echo "(dry run)" || git -C "$DIR" rev-parse --short HEAD )"

DEPLOY="$BASE/rive-backend/deploy"
cd "$DEPLOY"
if grep -qE '^POSTGRES_PASSWORD=.+' .env 2>/dev/null; then FILES=(-f docker-compose.yml)
else FILES=(-f docker-compose.lite.yml); [ -f docker-compose.web.yml ] && FILES+=(-f docker-compose.web.yml); fi
run docker compose "${FILES[@]}" build "$(case "$REPO" in rive-backend) echo backend ;; rive-admin) echo admin ;; rive-store) echo store ;; esac)"
run docker compose "${FILES[@]}" up -d
echo "==> done. Check /health and the site. The database was not touched."
[ "$REF" = "--forward" ] || echo "==> $REPO is now on a detached commit: update.sh will refuse to touch it until you run: rollback.sh $REPO --forward"
