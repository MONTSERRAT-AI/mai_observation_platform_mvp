#!/usr/bin/env bash
# saas-2.5 stop point D — webhook override for MAI's TEST number only (1079483095237963) → staging.
#
#   scripts/saas/test-number-override.sh            # check: GET only, prints the before state
#   scripts/saas/test-number-override.sh --apply    # one POST /1079483095237963 → staging entry
#   scripts/saas/test-number-override.sh --remove   # one POST /1079483095237963 with an empty URL
#
# Runs with the STAGING web env injected (railway run), so the token, the app secret and the
# verify token stay in memory and are never printed. The database is read over a read-only session;
# after Meta confirms an --apply/--remove, ONE statement records the route (webhook_route and its
# date) on the fixed test connection (saas-2.7), so MAI's record follows Meta. See scripts/saas/README.md.
set -euo pipefail
case "${1:-}" in ""|--apply|--remove) ;; *) echo "usage: $0 [--apply|--remove]" >&2; exit 2 ;; esac
here="$(cd "$(dirname "$0")" && pwd)"
url="$(railway variables -s Postgres -e staging --json 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let v;try{v=JSON.parse(s).DATABASE_PUBLIC_URL}catch{}if(!v)process.exit(1);process.stdout.write(v)})')" \
  || { echo "could not read the staging DATABASE_PUBLIC_URL (is this folder linked with 'railway link'?)" >&2; exit 1; }
sep='?'; case "$url" in *\?*) sep='&' ;; esac
export SAAS_READONLY_DATABASE_URL="${url}${sep}sslmode=no-verify&options=-c%20default_transaction_read_only%3Don"
export SAAS_STAGING_DATABASE_URL="${url}${sep}sslmode=no-verify"
# Run from a checkout linked to the Railway project (`railway link`), like run-check.sh.
root="$(cd "$here/../.." && pwd)"
exec railway run -s "Web service" -e staging -- "$root/node_modules/.bin/tsx" "$root/src/scripts/saasTestNumberOverride.ts" "$@"
