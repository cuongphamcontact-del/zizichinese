#!/bin/sh
# Sao lưu mỗi đêm 02:30 (giờ container) : DB (pg_dump custom) + kho file. Giữ KEEP_DAYS ngày.
set -eu
run() {
  ts=$(date +%Y%m%d-%H%M%S)
  pg_dump -h db -U zizi -d zizi -Fc -f /backups/db-$ts.dump
  tar -czf /backups/storage-$ts.tar.gz -C /data storage
  find /backups -type f -mtime +"$KEEP_DAYS" -delete
  echo "[backup] xong $ts"
}
[ "${1:-}" = "now" ] && { run; exit 0; }
while true; do
  now=$(date +%H%M)
  if [ "$now" = "0230" ]; then run || echo "[backup] LỖI"; sleep 61; fi
  sleep 30
done
