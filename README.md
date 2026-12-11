# ZiZi Chinese 🐛

Website bán khóa học tiếng Trung & tài liệu — thương hiệu **ZiZi Chinese**.

Giao diện mobile-first, mascot bé sâu ZiZi, có trang bán hàng, khu vực học viên và trang quản trị.

## Trạng thái

Đây là **bản prototype giao diện** (một file HTML tĩnh): giao diện và các luồng (mua hàng, thanh toán mô phỏng, khu vực học, quản trị) chạy và bấm được đầy đủ, nhưng **dữ liệu chưa được lưu** — tải lại trang là về mặc định.

Để vận hành thật (lưu đơn hàng, học viên, thanh toán tự động), xem lộ trình trong `docs/spec-ky-thuat.md`.

## Chạy thử

Chỉ cần mở `index.html` bằng trình duyệt. Không cần cài đặt gì.

- Trang chủ mở mặc định (giao diện mobile).
- Vào **quản trị**: thêm `#quantri` vào cuối URL (ví dụ `.../index.html#quantri`), hoặc phím tắt `Ctrl/Cmd + Shift + A`. Mật khẩu **giữ riêng, không lưu trong repo công khai**.

## Cấu trúc

```
zizichinese/
├── index.html          # Toàn bộ website (1 file: HTML + CSS + JS)
├── README.md
├── .gitignore
└── docs/
    ├── sitemap.md      # Sơ đồ site + bản đồ chỉnh sửa nhanh
    └── spec-ky-thuat.md# Mô tả kỹ thuật để dựng bản thật (Supabase + SePay)
```

Trong `index.html` có sẵn "biển chỉ đường": bấm `Ctrl+F` tìm các nhãn `@THEME`, `@DATA-PRODUCTS`, `@MAP-HOME`, `@MASCOT`… để nhảy đúng chỗ cần sửa.

## Triển khai

- **Hosting thường (cPanel):** upload `index.html` vào `public_html`.
- **GitHub Pages:** Settings → Pages → chọn nhánh `main`, thư mục `/root` → web chạy tại `https://<user>.github.io/zizichinese/`.

## Lưu ý bảo mật

Mọi thứ trong file này chạy ở trình duyệt nên **ai cũng xem được mã nguồn**. Vì vậy repo này **không được** chứa: mật khẩu thật, khóa API/token, thông tin khách hàng thật, link file khóa học. Trang quản trị ở đây chỉ là lớp che cho bản demo — bản thật bắt buộc xác thực phía máy chủ.

## Lộ trình

Bản vận hành thật: Next.js + Supabase (DB/Storage/Auth) + SePay (thanh toán tự động). Chi tiết trong `docs/spec-ky-thuat.md`.

## Tuân thủ NĐ 248/2026 (cập nhật 08/12/2026) — GIỮ KHI BUILD LẠI TỪ index.src.html

Hồ sơ thông báo website trên online.gov.vn yêu cầu các nội dung sau. Khi build lại `index.html` từ `index.src.html`, phải giữ đủ:

1. Hai trang tĩnh riêng (không nằm trong index.html, build không ảnh hưởng):
   - `thong-tin-chu-quan/index.html` → https://zizichinese.com/thong-tin-chu-quan/
   - `quy-che-hoat-dong/index.html` → https://zizichinese.com/quy-che-hoat-dong/
2. Footer, cột "Chính sách" — 2 link đầu tiên:
   ```html
   <a href="/thong-tin-chu-quan/">Thông tin chủ quản nền tảng</a><a href="/quy-che-hoat-dong/">Quy chế hoạt động</a>
   ```
3. Mọi link `openPolicy('x')` dùng `href="/#chinh-sach/x"` (không dùng `href="#"`), để mỗi chính sách có đường dẫn thật.
4. Ngay sau `<div class="foot-legal" id="footLegal">…</div>` (khối này bị JS ghi đè nên phải là khối riêng):
   ```html
   <div class="foot-legal" style="border-top:0;padding-top:6px"><span>Người đại diện theo pháp luật: Phạm Duy Cường</span><span>GCN ĐKDN số 0319210523 cấp lần đầu ngày 10/10/2025 tại Phòng Đăng ký kinh doanh – Sở Tài chính Thành phố Hồ Chí Minh</span></div>
   ```
