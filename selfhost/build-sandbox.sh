#!/bin/sh
# CHỈ dùng trong môi trường build sau proxy (sandbox CI). Server thật: docker compose build bình thường.
set -e
cd "$(dirname "$0")"
for svc in db app; do
  df=$( [ $svc = db ] && echo selfhost/db/Dockerfile || echo selfhost/app/Dockerfile )
  docker build --network host --build-arg HTTPS_PROXY="$HTTPS_PROXY" --build-arg https_proxy="$HTTPS_PROXY" \
    --secret id=ca,src=/root/.ccr/ca-bundle.crt -f ../$df -t zizi-$svc ..
done
