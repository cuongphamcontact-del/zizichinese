# ZiZi Chinese: Kế hoạch tự host bằng Docker (bỏ Supabase)

> Bản kế hoạch để duyệt **trước khi** giao cho Antigravity code.
> Phạm vi: (1) đóng gói toàn bộ hệ thống vào Docker, tự quản dữ liệu, mở cổng 6000 cho tunnel;
> (2) cơ chế admin upload khoá học bằng file JSON chuẩn + nền tảng video chống tải/chống quay;
> (3) giữ nguyên luồng email và thanh toán SePay; (4) hệ thống kiểm thử.
>
> ⚠️ Repo này đang **public**. Không ghi mật khẩu, khoá API, IP nội bộ vào bất kỳ file nào trong repo.

---

## 0. Hiện trạng (đã đọc toàn bộ repo)

| Thành phần | Hiện tại | Ghi chú |
|---|---|---|
| Web chính | `index.html` 1 file (~560KB): HTML + CSS + JS, **JS đã bị xáo (obfuscate)** từ 31/10 | Bản đọc được `index.src.html` + `build-obf.js` **chỉ nằm trên máy local** (bị `.gitignore`), không có trong repo |
| Trang phụ | `bo-thu.html`, `tieng-trung-khu-cong-nghiep/index.html` | Dùng chung phiên đăng nhập Supabase |
| Hosting | GitHub Pages (`CNAME` = zizichinese.com) | |
| DB + Auth + Storage | Supabase (Postgres + RLS + GoTrue + bucket `covers`) | Trình duyệt gọi thẳng Supabase bằng anon key, bảo mật dựa vào RLS |
| Logic máy chủ | 5 Edge Function (Deno): `create-order`, `order-status`, `sepay-webhook`, `forgot-password`, `staff-invite` | |
| Thanh toán | SePay webhook (`Authorization: Apikey …`), VietQR `img.vietqr.io`, VAT 8%, mã giảm giá | |
| Email | Resend API (`RESEND_API_KEY`, `MAIL_FROM`) | 4 mẫu: cấp tài khoản, mở khoá, đặt lại mật khẩu, mời nhân viên |
| Tracking | FB Pixel + Conversions API (Purchase từ webhook), TikTok, GA4 | |
| Video | Link YouTube (nocookie) hoặc Bunny Stream iframe | **Không có DRM, không token**. Link YouTube xem được ngoài web |

**Bảng dữ liệu** (theo `supabase/schema.sql` + 5 file update): `profiles` (role admin/staff/student + `perms`), `products`, `lessons`, `lesson_files`, `product_files`, `orders` (+ items, fbp/fbc, zalo_name, invoice_info…), `enrollments`, `lesson_progress`, `settings`, `shipments`, `webhook_logs`, `discounts`, `vocab_words`, `vocab_progress`, `kcn_lessons`.

**Các lời gọi dữ liệu từ trình duyệt** (đếm trên bản đọc được gần nhất, commit `6637d5b`). Đây là danh sách phải chuyển sang API mới:

```
profiles: select×8 update×3          settings: select×4 upsert×4
products: select×2 update×2 upsert delete     product_files: select×2 insert delete
orders: select insert update×2 delete         enrollments: select×2 upsert×2
lessons: select insert delete                  discounts: select×2 insert update delete
vocab_words: select×3   vocab_progress: select upsert   kcn_lessons: select (trang KCN)
auth: signInWithPassword, signUp, signInWithOAuth(Google), signOut, getSession, getUser,
      updateUser, resetPasswordForEmail, exchangeCodeForSession, onAuthStateChange
storage: covers.upload / getPublicUrl          functions: staff-invite (+ fetch create-order, order-status, forgot-password)
```

### Rủi ro / lỗi phát hiện khi đọc (sửa trong quá trình chuyển, không đổi hành vi với khách)

1. **Thiếu mã nguồn đọc được.** 21 commit gần nhất chỉ có bản đã xáo. **Bắt buộc** đưa `index.src.html` + `build-obf.js` (trên máy anh/chị) cho Antigravity. Nếu mất, phương án dự phòng là lấy `6637d5b` rồi làm lại 21 thay đổi sau đó (tốn công).
2. **`bo-thu.html` khoá nội dung chỉ ở trình duyệt**: toàn bộ nội dung nằm sẵn trong HTML công khai, ai xem mã nguồn cũng đọc được. Phải chuyển nội dung ra sau API có kiểm quyền.
3. **Bảng `discounts` cho khách đọc mọi mã đang bật** (policy `p_disc_read_active`), nên ai cũng liệt kê được toàn bộ mã giảm giá. API mới chỉ cho "kiểm tra 1 mã".
4. **Combo HSK1+2 mở khoá con ở trình duyệt** (`expandOwnedIds`). Phải chuyển sang máy chủ (bảng `product_bundles`).
5. `sepay-webhook`: nếu quên set `SEPAY_WEBHOOK_API_KEY` thì **nhận mọi request**. Bản mới bắt buộc có key, thiếu key thì không khởi động.
6. Mã đơn và mật khẩu sinh bằng `Math.random()`, cần đổi sang `crypto.randomInt`. `used_count` của mã giảm giá tăng lúc tạo đơn và bị race; nên tăng nguyên tử.
7. Nhiều thao tác admin ghi thẳng từ trình duyệt (đơn, quyền học, hồ sơ). Bản mới gom về API và kiểm quyền theo `perms`.

---

## 1. Kiến trúc mới: tất cả trong Docker Compose

```
Internet ─► zizi.homenet.io.vn (tunnel của anh/chị, lo HTTPS) ─► host:6000 (HTTP thường)
                                                                     │
                                                    ┌────────────────▼─────────────────┐
                                                    │ app (Node/Fastify) cổng 6000     │
                                                    │  /            web bán hàng       │
                                                    │  /quantri     trang quản trị     │
                                                    │  /api/*       REST API + webhook │
                                                    │  /uploads/*   ảnh bìa (công khai)│
                                                    │  /files/*     file bảo vệ (kiểm  │
                                                    │               quyền rồi stream)  │
                                                    └───┬──────────────┬───────────────┘
                                                        │              │ volume `data` (uploads + file tài liệu)
                                               ┌────────▼┐   ┌─────────▼┐       ┌──────────────┐
                                               │postgres │◄──│ worker   │──────►│ Resend/SePay │
                                               │  16     │   │(email,   │       │ FB CAPI      │
                                               └────┬────┘   │ video…)  │──────►│ Nhà cung cấp │
                                                    │        └──────────┘       │ video DRM    │
                                               ┌────▼────┐                      └──────────────┘
                                               │ backup  │ pg_dump + volume data mỗi đêm, giữ 14 bản
                                               └─────────┘
```

| Service | Image | Vai trò |
|---|---|---|
| `app` | Node 22 + TypeScript + **Fastify** + Zod + Kysely | **Không dùng nginx.** Một container mở thẳng cổng HTTP **6000**, tự phục vụ tất cả: web tĩnh (`@fastify/static`), trang quản trị `/quantri`, REST API, webhook SePay, gửi mail, import khoá học. File bảo vệ được app kiểm quyền rồi stream từ volume (người dùng không bao giờ thấy đường dẫn file thật). App tự gắn header bảo mật (`@fastify/helmet`: CSP, X-Frame-Options…) và nén (`@fastify/compress`) |
| `worker` | cùng image `app`, lệnh khác | Việc nền: gửi lại mail lỗi, đẩy video lên nhà cung cấp video, huỷ đơn pending quá hạn, gửi CAPI |
| `db` | postgres:16-alpine | Dữ liệu, volume `pgdata`. **Không mở cổng ra ngoài** |
| `backup` | postgres:16-alpine + cron | `pg_dump` + nén `uploads` mỗi đêm, giữ 14 bản (tuỳ chọn rclone đẩy lên cloud) |
| `mailpit` | axllent/mailpit | **Chỉ ở profile `test`**: hộp thư giả để kiểm thử email |

**Lý do chọn:** Bỏ nginx nên chỉ còn 1 cổng, 1 tiến trình web, ít cấu hình hơn. Tunnel đã lo HTTPS, nên app chỉ cần HTTP và tin header `X-Forwarded-*` từ tunnel (`trustProxy`). Postgres giữ nguyên schema cũ, nên chuyển dữ liệu gần như 1:1. Hàng đợi pg-boss chạy trên chính Postgres, không cần Redis. Fastify thì nhẹ, nhanh, dễ test. Lưu file trên volume local, kèm interface `Storage` để sau này đổi sang S3/R2/Bunny Storage mà không sửa code nghiệp vụ.

**Cổng 6000:**
- Container `app` lắng nghe `0.0.0.0:6000` bên trong. Compose map `127.0.0.1:6000:6000` nếu agent tunnel chạy **trên cùng máy**. Nếu agent tunnel ở máy khác trong LAN thì map IP LAN, **không** mở ra Internet.
- Lưu ý: Chrome/Firefox **chặn cổng 6000** (ERR_UNSAFE_PORT, vì là cổng X11). Khách đi qua tunnel bằng HTTPS 443 nên không bị ảnh hưởng, nhưng khi test trực tiếp `http://IP:6000` bằng trình duyệt sẽ bị chặn. Khi đó test bằng `curl`, hoặc mở qua domain tunnel.

**Cấu hình** chỉ qua file `.env` trên server (repo chỉ có `.env.example`):
`DATABASE_URL, SESSION_SECRET, SITE_URL, SEPAY_WEBHOOK_API_KEY, RESEND_API_KEY, MAIL_FROM, FB_PIXEL_ID, FB_CAPI_TOKEN, GOOGLE_CLIENT_ID/SECRET, VIDEO_PROVIDER + khoá của nhà cung cấp video, ADMIN_BOOTSTRAP_EMAIL`.

### 1.0 Trang quản trị tại `/quantri`

- Tunnel chỉ chuyển tiếp một cổng 6000. App định tuyến theo đường dẫn: `zizi.homenet.io.vn/quantri` (sau này là `zizichinese.com/quantri`) là trang quản trị.
- Tách code admin ra khỏi `index.html` công khai thành trang riêng `/quantri`, **giao diện admin giữ nguyên**. Khách mua hàng không còn tải code admin về máy.
- Chưa đăng nhập thì `/quantri` hiện form đăng nhập. Đăng nhập rồi nhưng không phải admin/staff thì báo "không có quyền". Mọi API `/api/admin/*` **luôn** kiểm quyền ở máy chủ, không phụ thuộc vào trang.
- Link cũ `/#quantri` và phím tắt `Ctrl/Cmd+Shift+A` tự chuyển sang `/quantri`. Bỏ hẳn mật khẩu admin nhúng trong JS.
- Các đường dẫn khác: `/` web bán hàng, `/bo-thu.html`, `/tieng-trung-khu-cong-nghiep/`, `/api/*`, `/uploads/*`, `/files/*`, `/schemas/*`.

### 1.1 Thay Supabase Auth bằng auth tự viết

- Bảng `users(id uuid, email unique, password_hash, email_confirmed_at, created_at, last_sign_in_at, raw_meta jsonb)`, `sessions(id, user_id, token_hash, expires_at, ip, ua)`, `password_resets(token_hash, user_id, expires_at, used_at)`.
- **Giữ nguyên mật khẩu học viên:** Supabase lưu bcrypt trong `auth.users.encrypted_password`. Copy nguyên hash sang, đăng nhập kiểm bằng bcrypt, sau đó (tuỳ chọn) băm lại bằng argon2id. Học viên **không phải đặt lại mật khẩu**.
- Giữ nguyên `id` (uuid) của user, nên `profiles`, `orders`, `enrollments` không phải đổi khoá.
- Phiên đăng nhập dùng cookie `HttpOnly; Secure; SameSite=Lax`, token ngẫu nhiên lưu dạng hash trong DB, thu hồi được. Không dùng JWT trong localStorage.
- Chống CSRF: kiểm header `Origin` cho mọi request POST/PUT/PATCH/DELETE. Rate-limit đăng nhập/quên mật khẩu theo IP + email.
- Google đăng nhập: OIDC (Authorization Code + PKCE). Cần tạo OAuth client mới với redirect `SITE_URL/api/auth/google/callback`.

### 1.2 Thay RLS bằng kiểm quyền trong API

Mỗi policy RLS cũ thành một hàm/middleware **có test riêng**:

| RLS cũ | Thay bằng |
|---|---|
| `is_admin()` / `is_owner()` / staff `perms` | `requireRole('admin')`, `requirePerm('orders'\|'products'\|…)` |
| `p_products_public_read` | Route công khai chỉ trả `published = true` |
| `p_lessons_read` (preview hoặc đã sở hữu) | `canAccessProduct(user, productId)` |
| `owns_vocab()`, `owns_kcn()` | `canAccessProduct(user, slug)` dùng chung, có `expires_at` + **combo** |
| `p_orders_own`, `p_enroll_own`, `p_progress_own` | Lọc theo `user_id = session.user.id` |
| Bucket `covers` public | `/uploads/covers/*` public (app phục vụ từ volume); mọi file khác đều phải qua `/files/*` có kiểm quyền |

### 1.3 Danh sách API (thay cho supabase-js)

```
Công khai   GET  /api/products, /api/products/:slug, /api/settings/public
            POST /api/discounts/check            (chỉ kiểm 1 mã, không liệt kê)
            POST /api/orders                     (= create-order, logic giữ nguyên)
            GET  /api/orders/:code/status        (= order-status)
Auth        POST /api/auth/signup | login | logout | forgot | reset | change-password
            GET  /api/auth/me, /api/auth/google, /api/auth/google/callback
Học viên    GET  /api/me/enrollments
            GET  /api/learn/:slug/lessons        (buổi preview hoặc khoá đã sở hữu)
            POST /api/learn/lessons/:id/playback (trả token/URL phát video ngắn hạn)
            POST /api/learn/progress
            GET  /api/learn/:slug/files/:id      (→ link tải ký, hết hạn 5 phút)
            GET  /api/vocab?level=…  ·  GET/PUT /api/me/vocab-progress
            GET  /api/content/kcn  ·  GET /api/content/bo-thu
Admin       CRUD /api/admin/products (+ /reorder), lessons, lesson-files, product-files, discounts
            GET/POST/PATCH /api/admin/orders (đổi sang paid → fulfillOrder() giống webhook)
            /api/admin/students, /enrollments (cấp/thu hồi), /settings, /webhook-logs, /staff (= staff-invite)
            POST /api/admin/uploads, /api/admin/course-import (Phần 2)
            GET  /api/admin/reports/*
Webhook     POST /api/webhooks/sepay
Tương thích /functions/v1/create-order | order-status | sepay-webhook | forgot-password
            → alias sang route mới, đỡ phải sửa front-end và tiện chuyển đổi SePay
```

**Front-end:** giữ nguyên giao diện (HTML/CSS), chỉ thay tầng dữ liệu. Tạo `assets/zizi-api.js` với các hàm rõ ràng (`api.products.list()`, `api.auth.login()`…) rồi thay khoảng 50 chỗ gọi `sb.*` trong `index.src.html`, `bo-thu.html`, trang KCN. **Không** viết "shim giả supabase-js" cho phép trình duyệt tự chọn bảng/điều kiện, vì như vậy lại mở lỗ hổng. Bước build (obfuscate) giữ như cũ, chạy trong Docker build.

### 1.4 Chuyển TOÀN BỘ dữ liệu hiện tại vào Docker

Nguyên tắc: sau khi chuyển, hệ thống **không còn phụ thuộc Supabase cho bất kỳ dữ liệu nào**. Mọi thứ nằm trong volume Docker (`pgdata` + `data`) và được backup hằng đêm.

| Dữ liệu | Hiện ở đâu | Chuyển vào |
|---|---|---|
| Tất cả bảng `public.*`: products, lessons, lesson_files, product_files, orders, enrollments, lesson_progress, settings, shipments, webhook_logs, discounts, **vocab_words (5000 từ)**, vocab_progress, **kcn_lessons**, profiles (role/perms) | Supabase Postgres | Postgres trong Docker, **giữ nguyên id** |
| Tài khoản: `auth.users` (id, email, **hash mật khẩu bcrypt**, email_confirmed_at, created_at, metadata) | Supabase Auth | Bảng `users`. Học viên đăng nhập bằng mật khẩu cũ |
| File: **mọi bucket** Supabase Storage (`covers` và bucket khác nếu có) | Supabase Storage | Volume `data/uploads/…`, rồi viết lại mọi URL trong DB |
| File tài liệu/bài tập có link trỏ ra Supabase (trong `file_url`, `cover_url`, `gallery`, `landing_json`, `settings`) | Supabase Storage | Tải về volume, viết lại URL |
| Ảnh/video trong `assets/` + các trang HTML | Repo / GitHub Pages | Đóng vào image `app` |
| Nội dung Bộ thủ đang nằm cứng trong `bo-thu.html` | HTML công khai | Bảng `content_blocks` (chỉ người mua đọc được) |
| Video bài học | YouTube / Bunny (chỉ lưu link trong `lessons`) | Link được giữ nguyên trong DB. **File video gốc** (nếu anh/chị còn giữ) được chép vào volume `data/video-masters/` làm bản lưu trữ. Video phát cho học viên vẫn đi qua nhà cung cấp DRM (mục 2.3) |
| Dữ liệu từng nạp riêng ngoài repo (file seed 5000 từ, seed KCN) | Đã nằm trong Supabase | Đi theo bảng `vocab_words` / `kcn_lessons` ở trên, không cần file seed nữa |
| Bí mật: SePay key, Resend key, FB CAPI token… | Supabase Edge Function Secrets | File `.env` trên server (không vào repo) |

**Các bước:**
1. Lấy connection string Postgres + service key của project Supabase, đặt vào `.env` trên server (chỉ dùng lúc chuyển).
2. Script `scripts/migrate-from-supabase.ts`, chạy bằng `docker compose run --rm app migrate-supabase`:
   - dump toàn bộ `public.*` + `auth.users` → nạp vào Postgres Docker;
   - liệt kê **tất cả bucket** → tải mọi object về `data/uploads/<bucket>/…`;
   - quét **mọi cột text/jsonb** tìm URL `*.supabase.co` → tải file về volume và thay bằng `/uploads/…` hoặc `/files/…`;
   - chạy lại nhiều lần không trùng; có `--dry-run`.
3. **Kiểm tra tự động sau khi chuyển** (script báo đỏ nếu sai):
   - số dòng mọi bảng cũ = mới, và mọi khoá ngoại hợp lệ;
   - số file trong mọi bucket = số file trong volume, cùng dung lượng/checksum;
   - **không còn chuỗi `supabase.co`** ở bất kỳ đâu trong DB hay trong code front-end;
   - 3 tài khoản test tạo sẵn trên Supabase đăng nhập được bằng mật khẩu cũ.
4. **Cắt chuyển (cutover)**, khoảng 15–30 phút ngoài giờ cao điểm: tạm dừng nút mua ở web cũ → chạy migrate lần cuối (lấy đơn/học viên mới phát sinh) → đổi URL webhook trong SePay sang `https://zizichinese.com/api/webhooks/sepay` → trỏ tunnel/DNS zizichinese.com vào cổng 6000 → kiểm nhanh bằng một đơn 2.000đ → mở lại.
5. Giữ project Supabase ở chế độ chỉ đọc **30 ngày** để đối soát, rồi mới xoá.

---

## 2. Upload khoá học bằng file JSON chuẩn

### 2.1 Định dạng gói khoá học `zizi-course` v1

Admin upload **một file `.json`** (video/tài liệu là link có sẵn) **hoặc một file `.zip`** (`course.json` + thư mục `videos/`, `files/`, `cover.jpg`). Hệ thống đọc trường `format` + `version` để tự nhận diện loại gói.

```json
{
  "format": "zizi-course",
  "version": 1,
  "product": {
    "slug": "khoa-hsk3",
    "type": "video",
    "name": "Khoá HSK3",
    "subtitle": "Từ HSK2 lên HSK3 trong 8 tuần",
    "description": "…",
    "char_icon": "三",
    "level_label": "HSK 3",
    "price": 1000000,
    "original_price": 1450000,
    "status": "sale",
    "tags": ["HSK3"],
    "cover": "cover.jpg",
    "landing": { "hero": {}, "outline": [], "faq": [] },
    "published": false
  },
  "modules": [
    {
      "title": "Phần 1 · Nhập môn",
      "lessons": [
        {
          "key": "b01",
          "title": "Buổi 1 · Ôn HSK2",
          "is_preview": true,
          "duration_sec": 1260,
          "video": { "source": "file", "path": "videos/b01.mp4" },
          "files": [{ "name": "Bài tập buổi 1.pdf", "path": "files/b01.pdf" }],
          "content": [
            { "type": "vocab",    "items": [{ "word": "已经", "pinyin": "yǐjīng", "meaning": "đã" }] },
            { "type": "dialogue", "lines": [{ "zh": "你好", "py": "nǐ hǎo", "vi": "Xin chào" }] },
            { "type": "quiz",     "questions": [{ "q": "…", "choices": ["…"], "answer": 0 }] }
          ]
        }
      ]
    }
  ]
}
```

`video` nhận một trong các dạng sau: `{ "source": "file", "path": … }` (upload lên nhà cung cấp video), `{ "provider": "bunny"|"vdocipher"|"youtube", "id": … }` (đã có sẵn).

Các loại gói tự nhận diện:

| `format` | Ý nghĩa | Ghi vào |
|---|---|---|
| `zizi-course` | Khoá học/tài liệu đầy đủ | `products`, `lessons`, `lesson_files`, `lesson_contents` |
| `zizi-vocab` | Bộ từ vựng (thay cho nạp tay 5000 từ) | `vocab_words` |
| `zizi-content` | Nội dung học trên web kiểu KCN / Bộ thủ | `content_blocks` (thay cho `kcn_lessons` và nội dung cứng trong `bo-thu.html`) |
| (thiếu `format`) | Thử nhận diện các dạng cũ (mảng từ vựng, JSON KCN cũ) | Báo "đoán là …", admin xác nhận |

### 2.2 Luồng import (an toàn, xem trước, làm lại được)

```
Upload → Kiểm tra JSON Schema (ajv) → Bản XEM TRƯỚC thay đổi → Admin bấm "Áp dụng" → Import trong 1 transaction
                ↓ lỗi                       (tạo mới / cập nhật /           ↓
        Báo lỗi theo dòng/trường            buổi thêm / buổi xoá /     Worker đẩy video lên nhà cung cấp,
        ("modules[0].lessons[2].video       video cần upload)          trang tiến độ % cho từng video
         thiếu path")
```

- **Không tạo trùng:** khớp `product.slug` thì cập nhật; khớp `lesson.key` thì cập nhật buổi đó. Upload lại cùng file cho cùng kết quả (idempotent).
- **Mặc định `published: false`**: import xong admin xem lại rồi mới bật bán.
- Bảng `import_jobs` lưu file gốc, người import, bản chụp dữ liệu cũ, nên có **nút hoàn tác**.
- Có **nút "Xuất JSON"** cho khoá đang có: vừa làm mẫu, vừa sao lưu, vừa để test (xuất ra → import lại → dữ liệu phải y hệt).
- Có trang tải **file mẫu** + **JSON Schema** (`/schemas/zizi-course.v1.json`) để soạn bằng VS Code có gợi ý.
- Giới hạn: JSON ≤ 5MB, zip ≤ 5GB (upload chia mảnh tus/resumable), quét đuôi file và MIME, không giải nén đường dẫn kiểu `../`.

### 2.3 Video: chống tải và chống quay màn hình

**Nói thẳng:** không giải pháp nào (kể cả Netflix) chặn được 100% việc quay màn hình, vì người xem vẫn có thể cầm điện thoại quay lại. Cách làm thực tế là xếp nhiều lớp:

| Lớp | Tác dụng | Cách làm |
|---|---|---|
| 1. Không có file để tải | Chặn IDM, "Save video", copy link | Phát HLS/DASH chia mảnh + mã hoá. Link/token phát **ngắn hạn, gắn với user + phiên**, khoá domain. Không bao giờ để link MP4 trần |
| 2. DRM phần cứng | **Màn hình đen khi quay/chụp** trên Safari/iPhone/iPad/Mac (FairPlay), Android (Widevine L1), Edge/Windows (PlayReady SL3000) | Chỉ có ở nhà cung cấp multi-DRM. ⚠️ Chrome trên máy tính dùng Widevine L3 (phần mềm), nhiều công cụ quay vẫn quay được, nên cần thêm lớp 3 |
| 3. Watermark động | Ai quay lén thì video lộ email/SĐT của chính họ, truy được người làm lộ | Chữ mờ email + SĐT học viên, **chạy vị trí ngẫu nhiên** trên video |
| 4. Chống chia sẻ tài khoản | 1 tài khoản không cho 10 người xem | Giới hạn 1–2 luồng phát cùng lúc, tối đa N thiết bị, cảnh báo khi 1 tài khoản dùng nhiều IP/tỉnh |
| 5. Pháp lý | Răn đe | Điều khoản sử dụng, yêu cầu gỡ khi phát hiện video bị đăng lại |

**So sánh nhà cung cấp** (giá tham khảo, **phải kiểm lại trên trang chính thức** trước khi mua):

| Lựa chọn | DRM (đen màn hình) | Watermark động | Chi phí tham khảo | Nhận xét |
|---|---|---|---|---|
| **VdoCipher** | Widevine + FairPlay | **Có sẵn trong player** (email/SĐT/IP) | Gói Starter khoảng $149/năm, giới hạn băng thông theo gói | Chuyên cho e-learning, đủ 3 lớp ngay, nhưng băng thông theo năm, đắt nhanh khi đông |
| Bunny Stream + MediaCage Enterprise DRM | Widevine + FairPlay | Tự làm lớp phủ (dễ gỡ hơn) | Khoảng $99/tháng + phí theo license, cộng lưu trữ/băng thông rất rẻ | Web đang dùng Bunny sẵn. Hợp khi lượng xem lớn |
| Bunny Stream (MediaCage Basic + token) | Không (chỉ mã hoá + token) | Tự làm lớp phủ | Vài USD/tháng | Chống tải tốt, **không** chống quay. Hợp cho video học thử |
| Tự host trong Docker (ffmpeg → HLS AES-128) | Không | Tự làm lớp phủ | Chỉ tốn điện/mạng | Khoá giải mã lấy được bằng công cụ chuyên dụng. Băng thông upload mạng nhà **không đủ** cho nhiều học viên. Nếu tunnel là Cloudflare thì phát video qua tunnel nằm trong vùng xám điều khoản. **Không khuyến nghị** cho video chính |

**Đã chọn: Bunny Stream** (web đang dùng Bunny sẵn, rẻ nhất mỗi GB, không trần băng thông).
- **Bước 1, chạy ngay:** Bunny Stream + **MediaCage Basic** (mã hoá, không có link tải) + **Token Authentication** (link phát ký bằng khoá bí mật, hết hạn sau vài giờ, gắn với học viên) + chặn domain chỉ cho zizichinese.com. Chi phí chỉ là lưu trữ và băng thông, vài USD/tháng. Chặn được việc tải video, **chưa** chặn được quay màn hình.
- **Bước 2, bật khi doanh thu đủ:** **MediaCage Enterprise DRM** (Widevine + FairPlay), khoảng $99/tháng + phí license. Màn hình đen khi quay trên iPhone/Mac/Android. Cần liên hệ Bunny sales để kích hoạt và có chứng chỉ **FairPlay** từ Apple (cần tài khoản Apple Developer $99/năm, Apple duyệt mất vài ngày đến vài tuần, nên **nộp hồ sơ sớm**). Bật Enterprise bằng cách tạo một thư viện (library) mới trên Bunny và đưa video vào đó.
- **Watermark động:** Bunny chỉ có watermark tĩnh lúc mã hoá, không có watermark theo từng người xem. Web tự vẽ lớp phủ email + SĐT học viên **chạy vị trí ngẫu nhiên** đè lên player. Lớp phủ này người rành kỹ thuật có thể gỡ, nhưng đủ răn đe số đông.
- Code vẫn theo interface `VideoProvider` (`upload`, `getPlayback(user, lesson)`, `delete`, `status`) với adapter `bunny` (chính) và `youtube` (chỉ video học thử, giữ tương thích dữ liệu cũ), để sau này đổi hãng không phải viết lại.
- Video **không đi qua** server nhà/tunnel: học viên tải mảnh video trực tiếp từ CDN Bunny. Server nhà chỉ ký token.
- Bổ sung phía web: chặn chuột phải/phím tắt trên player (chỉ để răn đe), giới hạn 2 luồng phát cùng lúc mỗi tài khoản, ghi log phiên phát để đối soát chia sẻ tài khoản.
- Khoá bí mật cần cho `.env`: `BUNNY_STREAM_LIBRARY_ID`, `BUNNY_STREAM_API_KEY`, `BUNNY_TOKEN_AUTH_KEY`, `BUNNY_CDN_HOSTNAME`.

---

## 3. Giữ nguyên email và SePay (port 1:1)

**Không đổi** những thứ khách và SePay nhìn thấy:
- Mã đơn `ZIZI` + 6 ký tự, regex nhận diện `ZIZI[A-Z0-9]{4,8}`, ảnh `img.vietqr.io/image/{bank}-{acc}-compact2.png?amount=&addInfo=&accountName=`.
- Cách tính tiền: giá lấy từ DB, tài liệu bản cứng = `hard_price + ship_fee`, mã giảm giá (amount/percent, hạn, lượt, đơn tối thiểu), **VAT 8%** cộng sau giảm giá. Phản hồi JSON của `create-order` giữ đúng các trường cũ.
- Webhook: header `Authorization: Apikey <key>`, chống xử lý trùng theo `payload.id`, chỉ nhận `transferType = in`, chuyển thiếu tiền thì đơn sang `review`, trả 200 cho các trường hợp "bỏ qua hợp lệ". Ghi `webhook_logs.note` **cùng các chuỗi cũ** (`order_paid`, `enrolled:N`, `mail_sent`, `underpaid:…`, `order_not_found:…`) để admin đọc log như trước.
- Sau khi nhận tiền: tạo user (mật khẩu ngẫu nhiên) **hoặc** dùng user có sẵn → `enrollments` (bỏ món bản cứng, **mở combo**) → mail "cấp tài khoản" hoặc "mở khoá" → FB CAPI Purchase với `event_id = mã đơn`.
- 4 mẫu email HTML **copy nguyên văn**, vẫn gửi qua Resend với `MAIL_FROM` cũ, nên SPF/DKIM hiện có vẫn dùng được.
- Gom logic vào **một hàm `fulfillOrder(orderId, txn)`**, dùng chung cho webhook SePay **và** cho nút "Đánh dấu đã thanh toán" trong admin.
- Thêm (không đổi hành vi): gửi mail qua hàng đợi, thử lại 5 lần nếu Resend lỗi. Admin có nút "Gửi lại email".

---

## 4. Hệ thống kiểm thử

| Tầng | Công cụ | Kiểm cái gì |
|---|---|---|
| Unit | Vitest | Tính tiền (VAT, mã giảm giá, bản cứng + ship, giỏ nhiều món), sinh mã đơn, tách mã từ nội dung CK, `canAccessProduct` (hết hạn, combo), validator gói JSON |
| Tích hợp API | Vitest + Postgres thật (docker compose profile `test`) | Mọi route. **Ma trận phân quyền**: {khách, học viên, nhân viên có/không có perm, admin} × {mọi route}. Test tự liệt kê route nên route mới quên kiểm quyền sẽ làm test đỏ |
| Hợp đồng SePay | Bộ payload mẫu (fixtures) | Đúng tiền · trùng `id` gửi 2 lần · thiếu tiền · sai mã · không có header/sai key · `transferType=out` · đơn đã paid → kiểm trạng thái DB + `webhook_logs.note` + số mail gửi |
| Email | Mailpit + chuyển Resend sang chế độ giả | Tiêu đề, người nhận, có mật khẩu/link; so ảnh chụp (snapshot) HTML với mẫu cũ |
| So sánh với hệ cũ | Script parity | Cùng giỏ hàng + mã giảm giá: `create-order` cũ (Supabase) và mới phải ra **cùng số tiền** |
| Chuyển dữ liệu | Script kiểm | Đếm dòng từng bảng khớp; mọi khoá ngoại hợp lệ; tài khoản test tạo sẵn trên Supabase **đăng nhập được bằng mật khẩu cũ** |
| Import khoá học | Vitest + file mẫu | Gói hợp lệ/không hợp lệ; import 2 lần không trùng; xuất → nhập lại y hệt; zip có `../` bị chặn; hoàn tác |
| E2E | Playwright (viewport điện thoại) | Mua hàng: chọn khoá → form → thấy QR → giả webhook → trang tự chuyển "đã thanh toán" → mail trong Mailpit → đăng nhập → thấy khoá → video phát → lưu tiến độ. Admin: đăng nhập, sửa/sắp xếp sản phẩm, import JSON, tạo đơn tay → paid → học viên có quyền. Từ vựng, KCN, Bộ thủ: khách thấy bản thử, người mua thấy đủ |
| Bảo mật | Test tự động + OWASP ZAP baseline | Không có file/video nào tải được khi chưa có quyền; link ký hết hạn; rate-limit đăng nhập; CSRF; header bảo mật; **không có bí mật trong bundle front-end** (grep `re_`, `service_role`, key SePay); `npm audit` |
| Tải | k6 | 50 người cùng lúc vào trang chủ + tạo đơn, p95 < 500ms |
| Khôi phục | Script | Xoá DB staging → khôi phục từ bản backup đêm qua → web chạy lại |

- **CI (GitHub Actions):** lint → typecheck → unit → tích hợp (service Postgres) → build Docker image → E2E trên compose. Đỏ thì không merge.
- **Môi trường:** `zizi.homenet.io.vn` = **staging** (SePay test/sandbox hoặc đơn 2.000đ). zizichinese.com chỉ chuyển sau khi qua hết checklist nghiệm thu bên dưới.

### Checklist nghiệm thu trước khi cắt chuyển
- [ ] Toàn bộ test xanh trên CI và chạy lại được trên server
- [ ] Đơn thật 2.000đ: QR → tiền về → mail đến Inbox (không phải Spam) → đăng nhập → học được
- [ ] Học viên cũ (3 tài khoản chọn ngẫu nhiên) đăng nhập bằng mật khẩu cũ được, thấy đúng khoá đã mua
- [ ] Admin: số liệu tổng quan, đơn hàng, học viên khớp với Supabase
- [ ] Import 1 khoá mẫu bằng JSON, phát video DRM trên iPhone + Android + Chrome máy tính, thấy watermark
- [ ] Backup đêm chạy, khôi phục thử thành công
- [ ] Rollback: biết chính xác cách trả DNS + webhook SePay về Supabase trong 5 phút

---

## 5. Lộ trình giao cho Antigravity (mỗi giai đoạn dừng lại chờ duyệt)

| GĐ | Nội dung | Kết quả nghiệm thu |
|---|---|---|
| 0 | Nhận `index.src.html` + `build-obf.js`, khảo sát, viết `ARCHITECTURE.md` + danh sách API chi tiết | Anh/chị duyệt tài liệu |
| 1 | Khung Docker Compose (app cổng 6000, không nginx), migrations Postgres (schema cũ + bảng auth/sessions/import_jobs/content_blocks/product_bundles), CI, khung test | `docker compose up` chạy, `/api/health` OK qua cổng 6000 |
| 2 | Auth + phân quyền + ma trận test phân quyền | Đăng ký/đăng nhập/quên mật khẩu chạy, test phân quyền xanh |
| 3 | Port 5 Edge Function: đơn hàng, SePay, email, nhân viên + test hợp đồng SePay + parity | Đơn thử trên staging chạy trọn vòng |
| 4 | API học viên + admin, tách admin ra `/quantri`, thay toàn bộ `sb.*` ở front-end, chuyển nội dung Bộ thủ/KCN ra sau API | E2E mua → học → admin xanh |
| 5 | Script chuyển **toàn bộ** dữ liệu (DB, tài khoản, mọi bucket, link file) vào Docker + chạy thử trên staging | Đếm dòng + đếm file khớp, không còn `supabase.co`, mật khẩu cũ dùng được |
| 6 | Import khoá học JSON/zip + xuất JSON + hoàn tác | Test import xanh, file mẫu + schema |
| 7 | `VideoProvider` + Bunny (token + MediaCage, sẵn sàng Enterprise DRM) + watermark lớp phủ + giới hạn thiết bị | Phát video DRM trên 3 nền tảng |
| 8 | Backup/khôi phục, giám sát (healthcheck, log, cảnh báo lỗi webhook), tài liệu vận hành | Diễn tập khôi phục thành công |
| 9 | Cắt chuyển theo mục 1.4 | Checklist nghiệm thu đủ dấu ✓ |

---

## 6. Việc anh/chị cần chuẩn bị

1. **Đổi ngay mật khẩu root** của server (đã gửi qua chat). Tạo user `deploy` dùng SSH key, cho vào nhóm `docker`, tắt đăng nhập root bằng mật khẩu. **Không** dán mật khẩu vào prompt của Antigravity hay vào repo.
2. File `index.src.html` + `build-obf.js` (+ `quiz_src/` nếu có).
3. Connection string Postgres + service key của Supabase, và file video gốc nếu còn giữ (chỉ dùng lúc chuyển dữ liệu, giữ ở `.env` trên server).
4. Xác nhận server có Docker Engine + compose plugin, tối thiểu 2 vCPU / 4GB RAM / 40GB đĩa trống (chưa tính video, vì video nằm ở nhà cung cấp).
5. Agent tunnel chạy trên cùng máy với Docker hay máy khác? (để chọn bind `127.0.0.1:6000` hay IP LAN)
6. Tài khoản Bunny Stream (bật Token Authentication), nộp hồ sơ chứng chỉ FairPlay với Apple sớm nếu định bật DRM, và tạo OAuth client Google mới nếu muốn giữ đăng nhập Google.
7. Cân nhắc chuyển repo sang **private** để commit được mã nguồn đọc được, khỏi phải giữ bản src ngoài repo.
