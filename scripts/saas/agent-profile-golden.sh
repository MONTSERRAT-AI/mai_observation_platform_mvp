#!/usr/bin/env bash
# saas-3.3 — THE GOLDEN TEST against real turns, READ-ONLY (src/scripts/agentProfileGolden.ts).
#
#   scripts/saas/agent-profile-golden.sh <staging|production> [--since ISO] [--limit N]
#
# The database URL comes from the Railway CLI (Postgres service of that environment) unless
# READONLY_DATABASE_URL is set. The script forces the session read-only twice and prints counts only;
# the URL is never printed. See scripts/saas/README.md.
set -euo pipefail

env_name="${1:-}"
case "$env_name" in
  staging|production) shift ;;
  *) echo "usage: $0 <staging|production> [--since ISO] [--limit N]" >&2; exit 2 ;;
esac
here="$(cd "$(dirname "$0")" && pwd)"

url="${READONLY_DATABASE_URL:-}"
if [ -z "$url" ]; then
  url="$(railway variables -s Postgres -e "$env_name" --json 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let v;try{v=JSON.parse(s).DATABASE_PUBLIC_URL}catch{}if(!v)process.exit(1);process.stdout.write(v)})')" \
    || { echo "could not read DATABASE_PUBLIC_URL for $env_name (is this folder linked with 'railway link'? or set READONLY_DATABASE_URL)" >&2; exit 1; }
fi

echo "== agent-profile golden on $env_name (read-only) =="
cd "$here/../.."
GOLDEN_DATABASE_URL="$url" exec node --import tsx src/scripts/agentProfileGolden.ts "$@"
