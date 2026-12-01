#!/usr/bin/env bash
# =====================================================================
# ZiZi Chinese — cài đặt / cập nhật trên server (chạy bằng user có quyền docker)
#   Lần đầu:   curl -fsSL https://raw.githubusercontent.com/cuongphamcontact-del/zizichinese/<nhánh>/selfhost/deploy.sh | bash -s -- <nhánh>
#   Cập nhật:  cd /opt/zizi/selfhost && ./deploy.sh
# Kết quả: web chạy ở http://127.0.0.1:6000 (tunnel trỏ vào đây), /quantri là trang quản trị.
# =====================================================================
set -euo pipefail
BRANCH="${1:-${ZIZI_BRANCH:-claude/clever-goodall-5tpak9}}"
DIR="${ZIZI_DIR:-/opt/zizi}"
REPO="https://github.com/cuongphamcontact-del/zizichinese.git"

say() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31mLỖI: %s\033[0m\n' "$*"; exit 1; }

# 1) Docker
if ! command -v docker >/dev/null 2>&1; then
  say "Cài Docker"
  curl -fsSL https://get.docker.com | sh
fi
docker compose version >/dev/null 2>&1 || die "Thiếu docker compose plugin (apt install docker-compose-plugin)"

# 2) Mã nguồn
if [ ! -d "$DIR/.git" ]; then
  say "Tải mã nguồn vào $DIR (nhánh $BRANCH)"
  mkdir -p "$DIR" && git clone --branch "$BRANCH" "$REPO" "$DIR"
else
  say "Cập nhật mã nguồn ($BRANCH)"
  git -C "$DIR" fetch origin "$BRANCH" && git -C "$DIR" checkout "$BRANCH" && git -C "$DIR" pull --ff-only origin "$BRANCH"
fi
cd "$DIR/selfhost"

# 3) .env (chỉ tạo lần đầu; bí mật sinh ngẫu nhiên, KHÔNG in ra màn hình)
if [ ! -f .env ]; then
  say "Tạo .env với mật khẩu ngẫu nhiên"
  cp .env.example .env
  r() { openssl rand -hex "$1"; }
  sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(r 24)/; s/^AUTHENTICATOR_PASSWORD=.*/AUTHENTICATOR_PASSWORD=$(r 24)/; s/^JWT_SECRET=.*/JWT_SECRET=$(r 32)/" .env
  chmod 600 .env
  echo "   → Mở $DIR/selfhost/.env và điền SEPAY_WEBHOOK_API_KEY, RESEND_API_KEY (và FB_*, GOOGLE_* nếu dùng), rồi chạy lại ./deploy.sh"
fi
chmod 600 .env
mkdir -p backups

# 4) Build + chạy
say "Build và khởi động"
docker compose up -d --build

# 5) Kiểm tra sức khoẻ
say "Kiểm tra http://127.0.0.1:6000"
for i in $(seq 1 40); do
  if curl -fsS http://127.0.0.1:6000/api/health 2>/dev/null | grep -q '"ok":true'; then
    curl -fsS -o /dev/null -w "   trang chủ: %{http_code}\n" http://127.0.0.1:6000/
    curl -fsS -o /dev/null -w "   /quantri : %{http_code}\n" http://127.0.0.1:6000/quantri
    say "XONG. Tunnel trỏ vào 127.0.0.1:6000 (hoặc BIND_ADDR trong .env)."
    grep -q '^SEPAY_WEBHOOK_API_KEY=.\+' .env || echo "   ⚠ Chưa có SEPAY_WEBHOOK_API_KEY → webhook SePay sẽ bị từ chối."
    grep -q '^RESEND_API_KEY=.\+' .env || echo "   ⚠ Chưa có RESEND_API_KEY → không gửi được email."
    exit 0
  fi
  sleep 3
done
docker compose ps; docker compose logs --tail=60 app
die "App chưa khoẻ sau 2 phút — xem log ở trên."
