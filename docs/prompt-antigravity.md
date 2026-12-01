# Prompt giao việc cho Antigravity

> Cách dùng: mở repo `zizichinese` trong Antigravity, đặt `index.src.html` + `build-obf.js` vào thư mục gốc
> (đã bị `.gitignore`, sẽ không bị commit). Dán **PROMPT CHÍNH** một lần. Sau mỗi giai đoạn, Anti dừng lại
> báo cáo; anh/chị duyệt xong thì dán **PROMPT GIAI ĐOẠN** tiếp theo.
> Không dán mật khẩu server vào đây. Anti chỉ deploy bằng SSH key của user `deploy`.

---

## PROMPT CHÍNH (dán 1 lần)

```
Bạn là kỹ sư trưởng của dự án ZiZi Chinese (web bán khoá học tiếng Trung, tiếng Việt, mobile-first).
Nhiệm vụ: chuyển hệ thống từ Supabase + GitHub Pages sang TỰ HOST hoàn toàn bằng Docker Compose,
không dùng Supabase nữa, giữ nguyên giao diện và hành vi với khách hàng.

ĐỌC KỸ TRƯỚC KHI LÀM:
- docs/ke-hoach-tu-host-docker.md   ← bản kế hoạch đã được duyệt, là NGUỒN SỰ THẬT. Làm đúng theo nó.
- supabase/schema.sql + supabase/update-*.sql   ← schema hiện tại
- supabase/functions/*/index.ts      ← 5 Edge Function phải port 1:1
- docs/spec-ky-thuat.md, docs/setup-sepay.md
- index.src.html (bản đọc được của index.html), bo-thu.html, tieng-trung-khu-cong-nghiep/index.html

CÔNG NGHỆ BẮT BUỘC:
- Docker Compose, KHÔNG dùng nginx/reverse proxy: container `app` (Node 22 + TypeScript + Fastify + Zod + Kysely)
  mở thẳng cổng HTTP 6000 và tự phục vụ web tĩnh, /quantri (trang quản trị), /api, /uploads, /files.
  Tunnel bên ngoài lo HTTPS và chuyển tiếp vào cổng 6000 (bật trustProxy). worker (cùng image, chạy pg-boss), db (postgres:16-alpine, không mở cổng ra ngoài), backup (pg_dump hằng đêm),
  mailpit (chỉ profile test).
- Auth tự viết: cookie phiên HttpOnly/Secure/SameSite=Lax, token lưu hash trong DB, bcrypt để kiểm hash
  cũ từ Supabase (giữ nguyên mật khẩu học viên), kiểm Origin chống CSRF, rate-limit đăng nhập.
- Kiểm quyền trong API thay cho RLS. Mỗi policy RLS cũ phải có test tương ứng.
- File: volume local qua interface Storage. File bảo vệ do app kiểm quyền rồi stream (hỗ trợ Range), không lộ đường dẫn thật.
- Trang quản trị tại /quantri: tách code admin khỏi index.html công khai, giữ nguyên giao diện admin;
  chưa đăng nhập thì hiện form đăng nhập; /#quantri và Ctrl/Cmd+Shift+A chuyển sang /quantri; bỏ mật khẩu nhúng JS.
- TOÀN BỘ dữ liệu hiện tại phải chuyển vào Docker (mục 1.4 kế hoạch): mọi bảng, tài khoản + hash mật khẩu,
  mọi bucket Storage, mọi URL supabase.co trong DB. Sau khi chuyển, không còn phụ thuộc Supabase.
- Video: interface VideoProvider, adapter chính là bunny (Bunny Stream), youtube chỉ cho video học thử.

LUẬT KHÔNG ĐƯỢC PHÁ:
1. Repo là PUBLIC. Tuyệt đối không commit mật khẩu, API key, connection string, IP nội bộ, dữ liệu khách.
   Chỉ commit .env.example. Không commit index.src.html / build-obf.js.
2. Luồng SePay và email giữ NGUYÊN hành vi (mục 3 trong kế hoạch): định dạng mã đơn, VietQR URL, VAT 8%,
   mã giảm giá, header "Authorization: Apikey", chống trùng theo payload.id, underpaid → 'review',
   các chuỗi note trong webhook_logs, 4 mẫu email HTML copy nguyên văn, gửi qua Resend, FB CAPI event_id = mã đơn.
   Gom vào 1 hàm fulfillOrder() dùng chung cho webhook và nút admin "đã thanh toán".
3. Giữ alias /functions/v1/{create-order,order-status,sepay-webhook,forgot-password} trỏ về route mới.
4. Front-end: KHÔNG thiết kế lại. Chỉ thay tầng dữ liệu (sb.* → assets/zizi-api.js với hàm tường minh).
   Không viết shim cho phép trình duyệt tự chọn bảng/điều kiện truy vấn.
5. Sửa các lỗ hổng đã liệt kê ở mục 0 của kế hoạch (bo-thu khoá ở client, discounts bị liệt kê, combo mở ở
   client, webhook không key, Math.random) mà không đổi trải nghiệm khách.
6. Không có code nào được coi là xong nếu chưa có test. Mỗi route mới phải nằm trong ma trận test phân quyền.
7. Làm TỪNG GIAI ĐOẠN theo mục 5 của kế hoạch. Hết mỗi giai đoạn: chạy toàn bộ test, commit, rồi DỪNG LẠI
   và báo cáo theo mẫu dưới. Không tự sang giai đoạn sau khi chưa được duyệt.
8. Gặp điểm mơ hồ hoặc phải đổi kế hoạch: hỏi trước, không tự quyết.
9. Không chạy lệnh phá huỷ trên server (xoá volume, drop DB, docker system prune) khi chưa được cho phép.

MẪU BÁO CÁO CUỐI MỖI GIAI ĐOẠN:
- Đã làm gì (danh sách file chính)
- Kết quả test: số test, pass/fail, dán output tóm tắt
- Cách tôi tự kiểm (lệnh chạy, URL mở, thao tác bấm)
- Rủi ro / việc còn tồn / câu hỏi cần tôi quyết

Bây giờ làm GIAI ĐOẠN 0: đọc toàn bộ tài liệu và mã nguồn trên, rồi viết docs/ARCHITECTURE.md gồm:
sơ đồ service, schema DB mới (bảng giữ nguyên + bảng thêm: users, sessions, password_resets, import_jobs,
content_blocks, product_bundles, lesson_contents, playback_sessions), danh sách API ĐẦY ĐỦ (method, path,
quyền, input/output) đối chiếu với từng lời gọi sb.* hiện có trong index.src.html (ghi số dòng),
kế hoạch test. Không viết code ứng dụng ở giai đoạn này. Xong thì dừng và báo cáo.
```

---

## PROMPT GIAI ĐOẠN (dán lần lượt sau khi duyệt)

**GĐ 1, hạ tầng**
```
Duyệt GĐ0. Làm GĐ1: docker-compose.yml (+ profile test), Dockerfile đa tầng cho app/worker (KHÔNG nginx;
app listen 0.0.0.0:6000, compose map ${BIND_ADDR:-127.0.0.1}:6000:6000), app phục vụ static + /quantri + /api, migrations Kysely cho toàn bộ schema,
.env.example, healthcheck cho mọi service, GitHub Actions (lint, typecheck, unit, integration với Postgres,
build image), khung Vitest + Playwright. Nghiệm thu: `docker compose up -d` rồi
`curl -s http://127.0.0.1:6000/api/health` trả {"ok":true,"db":true}, `curl -I http://127.0.0.1:6000/` và
`curl -I http://127.0.0.1:6000/quantri` trả 200. Dừng và báo cáo.
```

**GĐ 2, auth và phân quyền**
```
Duyệt GĐ1. Làm GĐ2: signup/login/logout/me/forgot/reset/change-password, Google OIDC, role admin/staff/student
+ perms, middleware requireRole/requirePerm/canAccessProduct (có expires_at và combo qua product_bundles).
Test: ma trận phân quyền tự động liệt kê mọi route; test đăng nhập bằng hash bcrypt kiểu Supabase ($2a$);
rate-limit; CSRF. Email quên mật khẩu dùng nguyên mẫu trong supabase/functions/forgot-password. Dừng và báo cáo.
```

**GĐ 3, đơn hàng, SePay, email**
```
Duyệt GĐ2. Làm GĐ3: port create-order, order-status, sepay-webhook, staff-invite sang Fastify, hành vi 1:1
(mục 3 kế hoạch). fulfillOrder() dùng chung. Email qua hàng đợi pg-boss, thử lại 5 lần, MAIL_TRANSPORT=resend|smtp
(smtp → mailpit khi test). Test hợp đồng SePay với fixtures: đúng tiền, gửi trùng, thiếu tiền, sai mã,
sai/thiếu key, transferType=out, đơn đã paid. Snapshot HTML email so với mẫu cũ. Script parity so số tiền
với create-order cũ (đọc URL Supabase từ biến môi trường, bỏ qua nếu không có). Dừng và báo cáo.
```

**GĐ 4, API học viên/admin và front-end**
```
Duyệt GĐ3. Làm GĐ4: toàn bộ API học viên + admin theo ARCHITECTURE.md; tạo assets/zizi-api.js; thay mọi sb.*
trong index.src.html, bo-thu.html, tieng-trung-khu-cong-nghiep/index.html; tách admin ra trang /quantri
(giữ nguyên giao diện, chuyển hướng từ /#quantri); bỏ thư viện supabase-js; chuyển nội
dung Bộ thủ và KCN ra sau API (content_blocks); chạy build-obf.js trong Docker build để ra index.html.
E2E Playwright (viewport iPhone): mua → QR → giả webhook → thành công → mail trong Mailpit → đăng nhập → học
→ lưu tiến độ; admin sửa/sắp xếp sản phẩm, tạo đơn tay → paid. Test: grep bundle không chứa bí mật. Dừng và báo cáo.
```

**GĐ 5, chuyển dữ liệu**
```
Duyệt GĐ4. Làm GĐ5 (mục 1.4 kế hoạch): scripts/migrate-from-supabase.ts, chạy bằng
`docker compose run --rm app migrate-supabase` (đọc SUPABASE_DB_URL + SUPABASE_URL/SERVICE_KEY từ .env):
chuyển TOÀN BỘ dữ liệu vào Docker: mọi bảng public.* (kể cả vocab_words, kcn_lessons, webhook_logs),
auth.users giữ id + encrypted_password, MỌI bucket Storage về volume data/uploads, quét mọi cột text/jsonb để
tải file có URL supabase.co về volume và viết lại URL. Chạy lại nhiều lần không trùng, có --dry-run.
Script kiểm sau chuyển: đếm dòng từng bảng, đếm file + checksum từng bucket, kiểm khoá ngoại,
0 chuỗi "supabase.co" trong DB và front-end, tài khoản test đăng nhập bằng mật khẩu cũ.
Viết docs/CUTOVER.md: các bước cắt chuyển + rollback trong 5 phút. Không tự chạy lên production. Dừng và báo cáo.
```

**GĐ 6, import khoá học JSON**
```
Duyệt GĐ5. Làm GĐ6 (mục 2.1–2.2 kế hoạch): JSON Schema zizi-course/zizi-vocab/zizi-content v1 phục vụ tại
/schemas/*.json, tự nhận diện định dạng, upload .json hoặc .zip (resumable, chặn ../, kiểm MIME), màn xem trước thay đổi,
áp dụng trong transaction, idempotent theo slug + lesson.key, mặc định published=false, import_jobs + hoàn tác,
nút xuất JSON, file mẫu tải về. UI admin theo đúng phong cách admin hiện có. Test: hợp lệ/không hợp lệ (báo
lỗi theo đường dẫn trường), import 2 lần, xuất→nhập lại y hệt, zip độc hại, hoàn tác. Dừng và báo cáo.
```

**GĐ 7, video bảo vệ**
```
Duyệt GĐ6. Làm GĐ7 (mục 2.3): VideoProvider + adapter bunny: upload qua Bunny Stream API (từ gói import, chạy
trong worker, hiện tiến độ), phát bằng embed có Token Authentication (ký SHA256 với BUNNY_TOKEN_AUTH_KEY, hết hạn
ngắn, chỉ cấp cho người có quyền), bật MediaCage, cấu hình được thư viện Enterprise DRM (chỉ đổi library id, không đổi code).
Adapter youtube chỉ cho video học thử. Lớp phủ watermark động email + SĐT học viên, đổi vị trí ngẫu nhiên.
playback_sessions: giới hạn 2 luồng đồng thời, giới hạn thiết bị, log IP. Test: người chưa mua không lấy được
token, token hết hạn bị từ chối, vượt số luồng bị chặn. Dừng và báo cáo kèm hướng dẫn tôi tự thử trên iPhone,
Android, Chrome máy tính.
```

**GĐ 8, vận hành**
```
Duyệt GĐ7. Làm GĐ8: backup đêm (pg_dump + uploads, giữ 14 bản, tuỳ chọn rclone), script khôi phục + test khôi phục,
log JSON có xoay vòng, trang admin "Sức khoẻ hệ thống" (webhook lỗi, mail lỗi, hàng đợi), k6 smoke test,
OWASP ZAP baseline, docs/VAN-HANH.md (deploy, cập nhật, xem log, khôi phục, đổi key). Deploy lên server qua
SSH user deploy (không dùng root), bind 127.0.0.1:6000, kiểm qua https://zizi.homenet.io.vn. Dừng và báo cáo.
```

**GĐ 9, cắt chuyển** (anh/chị làm cùng Anti, theo `docs/CUTOVER.md` và checklist nghiệm thu trong kế hoạch).
