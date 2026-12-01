# ZiZi Chinese: tự host bằng Docker

Toàn bộ hệ thống chạy trong Docker và **không dùng Supabase**. Chỉ có một cổng ra ngoài: **6000 (HTTP)**. Tunnel lo HTTPS rồi chuyển tiếp vào đây.

```
tunnel (HTTPS) ─► 127.0.0.1:6000 ─► app (Fastify)
                                     ├─ /              web bán hàng (index.html giữ nguyên)
                                     ├─ /quantri       trang quản trị
                                     ├─ /rest/v1/*  ─► rest (PostgREST) ─► db (Postgres 16, RLS gốc)
                                     ├─ /auth/v1/*     đăng nhập (thay Supabase Auth, giữ mật khẩu cũ)
                                     ├─ /storage/v1/*  kho file (volume `storage`)
                                     └─ /functions/v1/* create-order, order-status, sepay-webhook,
                                                        forgot-password, staff-invite (giữ nguyên hành vi)
backup: pg_dump + nén kho file lúc 02:30 mỗi đêm, giữ 14 ngày (thư mục selfhost/backups)
```

## Vì sao front-end không phải sửa
`index.html` hiện tại đã bị xáo code (bản đọc được không có trong repo). App tự chèn 2 đoạn script nhỏ vào HTML lúc phục vụ:
- Đổi mọi lời gọi `https://<ref>.supabase.co` về máy chủ này.
- Dùng thư viện supabase-js tự phục vụ, không lấy từ CDN.

Máy chủ trả lời đúng giao thức mà supabase-js mong đợi. Quyền dữ liệu vẫn do **các policy RLS gốc** trong `supabase/schema.sql` quyết định, nên bảo mật giữ nguyên như trên Supabase.

## Cài lần đầu trên server
```bash
curl -fsSL https://raw.githubusercontent.com/cuongphamcontact-del/zizichinese/claude/clever-goodall-5tpak9/selfhost/deploy.sh | bash
```
Script tự làm các việc sau:
1. Cài Docker nếu máy chưa có.
2. Tải mã nguồn về `/opt/zizi`.
3. Tạo `.env` với mật khẩu ngẫu nhiên.
4. Build và chạy, rồi kiểm tra `http://127.0.0.1:6000`.

Sau đó điền các khoá **giữ nguyên như đang dùng ở Supabase** vào `/opt/zizi/selfhost/.env`:
- `SEPAY_WEBHOOK_API_KEY`
- `RESEND_API_KEY`
- `MAIL_FROM`
- `FB_PIXEL_ID` và `FB_CAPI_TOKEN` (nếu dùng)

Rồi chạy lại:
```bash
cd /opt/zizi/selfhost && ./deploy.sh
```

- Nếu tunnel chạy trên **máy khác** trong mạng LAN, đặt `BIND_ADDR=<IP LAN của máy Docker>` trong `.env`.
- Chrome và Firefox **chặn cổng 6000** nếu gõ thẳng `http://IP:6000`. Đó là lỗi `ERR_UNSAFE_PORT`, không phải lỗi web. Hãy kiểm tra qua domain tunnel, hoặc bằng `curl`.

## Chuyển toàn bộ dữ liệu từ Supabase vào Docker
Xem mục *Chuyển dữ liệu* bên dưới (lệnh `migrate`).

## Lệnh vận hành thường dùng
```bash
cd /opt/zizi/selfhost
docker compose ps                         # trạng thái
docker compose logs -f app                # log web/API
./deploy.sh                               # cập nhật lên bản mới nhất của nhánh
docker compose exec backup sh /backup.sh now   # sao lưu ngay
ls -lh backups/                           # các bản sao lưu
```

Khôi phục từ bản sao lưu:
```bash
docker compose exec -T db pg_restore -U zizi -d zizi --clean --if-exists < backups/db-YYYYMMDD-HHMMSS.dump
docker compose run --rm -v "$PWD/backups:/b" --entrypoint sh app -c 'cd /data && tar -xzf /b/storage-YYYYMMDD-HHMMSS.tar.gz'
```

## Đổi URL webhook SePay (lúc cắt chuyển)
SePay → Tích hợp → Webhooks → sửa URL thành `https://<domain>/api/webhooks/sepay`. Đường dẫn cũ `/functions/v1/sepay-webhook` trên domain mới cũng vẫn chạy. Khoá API giữ nguyên.

## Phát triển và kiểm thử
```bash
cd selfhost && docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d db rest
cd app && npm ci && . ./dev-env.sh && npx vitest run
```
