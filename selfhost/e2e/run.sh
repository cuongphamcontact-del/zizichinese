#!/usr/bin/env bash
# E2E trên giao diện THẬT (index.html đã xáo code): mua khoá → QR → giả SePay → email → đăng nhập → thấy khoá.
# Cần: db+rest dev đang chạy (docker-compose.dev.yml), Playwright + Chromium cài sẵn.
set -euo pipefail
cd "$(dirname "$0")"; E2E=$PWD; MAILS=$(mktemp)
node mock-resend.cjs "$MAILS" & MOCK=$!
cd ../app; . ./dev-env.sh
export PORT=6100 RESEND_API_KEY=re_test RESEND_API_URL=http://127.0.0.1:6101/emails SITE_URL=http://127.0.0.1:6100 SEPAY_WEBHOOK_API_KEY=test-sepay-key NODE_ENV=development
psql "$DATABASE_URL" -qc "update settings set value='{\"bank\":\"MB\",\"account_no\":\"0123456789\",\"account_name\":\"ZIZI CHINESE\"}' where key='bank_info'"
npx tsx src/index.ts > /tmp/zizi-e2e-app.log 2>&1 & APP=$!
cleanup() { kill $APP $MOCK 2>/dev/null || true; psql "$DATABASE_URL" -qc "update settings set value='{\"bank\":\"\",\"account_no\":\"\",\"account_name\":\"ZIZI CHINESE\"}' where key='bank_info'"; }
trap cleanup EXIT
for i in $(seq 1 30); do curl -fs localhost:6100/api/health >/dev/null && break; sleep 1; done
cd "$E2E"; node purchase.e2e.cjs "$MAILS"
