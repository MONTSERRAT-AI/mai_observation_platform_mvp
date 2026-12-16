#!/usr/bin/env bash
# saas — run one READ-ONLY verification query against staging or production.
#
#   scripts/saas/run-check.sh <staging|production> <owner-equality|owner-columns|test-message-cleanup|assistant-mode|meta-wizard-cleanup|c1-dashboard-parity>
#
# The database URL comes from the Railway CLI (Postgres service of that environment) unless
# READONLY_DATABASE_URL is set. Either way the session is forced read-only twice: by the
# connection option default_transaction_read_only=on AND by the script's own BEGIN READ ONLY …
# ROLLBACK. The URL is never printed. See scripts/saas/README.md.
set -euo pipefail

env_name="${1:-}"
check="${2:-}"
here="$(cd "$(dirname "$0")" && pwd)"

case "$check" in
  owner-equality) sql="$here/owner-equality-check.sql" ;;
  owner-columns)  sql="$here/owner-column-check.sql" ;;
  test-message-cleanup) sql="$here/test-message-cleanup-check.sql" ;;
  assistant-mode) sql="$here/assistant-mode-check.sql" ;;
  meta-wizard-cleanup) sql="$here/meta-wizard-cleanup-check.sql" ;;
  c1-dashboard-parity) sql="$here/c1-dashboard-parity-check.sql" ;;
  *) echo "usage: $0 <staging|production> <owner-equality|owner-columns|test-message-cleanup|assistant-mode|meta-wizard-cleanup|c1-dashboard-parity>" >&2; exit 2 ;;
esac
case "$env_name" in
  staging|production) ;;
  *) echo "usage: $0 <staging|production> <owner-equality|owner-columns|test-message-cleanup|assistant-mode|meta-wizard-cleanup|c1-dashboard-parity>" >&2; exit 2 ;;
esac

# A PG 18 client (both Railway databases run PG 18); fall back to whatever psql is on PATH.
psql_bin="psql"
for p in /opt/homebrew/opt/postgresql@18/bin/psql /usr/local/opt/postgresql@18/bin/psql; do
  [ -x "$p" ] && psql_bin="$p" && break
done

url="${READONLY_DATABASE_URL:-}"
if [ -z "$url" ]; then
  url="$(railway variables -s Postgres -e "$env_name" --json 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let v;try{v=JSON.parse(s).DATABASE_PUBLIC_URL}catch{}if(!v)process.exit(1);process.stdout.write(v)})')" \
    || { echo "could not read DATABASE_PUBLIC_URL for $env_name (is this folder linked with 'railway link'? or set READONLY_DATABASE_URL)" >&2; exit 1; }
fi
sep='?'; case "$url" in *\?*) sep='&' ;; esac
url="${url}${sep}sslmode=require&options=-c%20default_transaction_read_only%3Don"

echo "== $check on $env_name (read-only) =="
"$psql_bin" "$url" -X -v ON_ERROR_STOP=1 -c 'SHOW default_transaction_read_only' -f "$sql"
