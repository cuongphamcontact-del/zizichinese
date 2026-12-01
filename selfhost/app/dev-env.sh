# Dùng khi phát triển: `. ./dev-env.sh` (trong selfhost/app) rồi `npx tsx src/index.ts` hoặc `npx vitest run`.
# Cần: cd selfhost && docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d db rest
_here="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
set -a; . "$_here/../.env"; set +a
export DATABASE_URL="postgres://zizi:${POSTGRES_PASSWORD}@127.0.0.1:55432/zizi"
export POSTGREST_URL="http://127.0.0.1:53000"
export WEB_ROOT="$(cd "$_here/../.." && pwd)"
export STORAGE_ROOT="${STORAGE_ROOT:-/tmp/zizi-storage}"
export NODE_ENV="${NODE_ENV:-test}"
