#!/bin/sh
# Đặt mật khẩu cho role authenticator (PostgREST dùng) từ biến môi trường
set -e
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -c "alter role authenticator with login password '${AUTHENTICATOR_PASSWORD}';"
