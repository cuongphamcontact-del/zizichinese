// 4 mẫu email HTML — COPY NGUYÊN VĂN từ supabase/functions/* (không sửa nội dung/giao diện).
// SITE_URL lấy từ cấu hình như Edge Function cũ.
import { config } from '../config.js';
const SITE_URL = config.siteUrl;

export function credEmail(name: string, email: string, pass: string, course: string) {
  return `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#243b36">
    <div style="background:#1aa88e;color:#fff;padding:22px;border-radius:14px 14px 0 0">
      <h2 style="margin:0">ZiZi Chinese · 字字</h2></div>
    <div style="border:1px solid #e4efe9;border-top:none;padding:24px;border-radius:0 0 14px 14px">
      <p>Chào ${name || "bạn"}, cảm ơn bạn đã mua <b>${course}</b>! 🎉</p>
      <p>Tài khoản học của bạn đã được <b>kích hoạt tự động</b>. Thông tin đăng nhập:</p>
      <table style="background:#f2faf8;border-radius:10px;padding:14px;width:100%;margin:12px 0">
        <tr><td style="padding:6px 10px;color:#5b726b">Email</td><td style="padding:6px 10px"><b>${email}</b></td></tr>
        <tr><td style="padding:6px 10px;color:#5b726b">Mật khẩu</td><td style="padding:6px 10px"><b>${pass}</b></td></tr>
      </table>
      <p style="text-align:center;margin:22px 0">
        <a href="${SITE_URL}/#dang-nhap" style="background:#1aa88e;color:#fff;text-decoration:none;padding:12px 26px;border-radius:999px;font-weight:700">Đăng nhập & vào học →</a>
      </p>
      <p style="font-size:13px;color:#5b726b">Vì bảo mật, bạn nên đổi mật khẩu sau khi đăng nhập lần đầu. Nếu cần hỗ trợ, trả lời email này nhé.</p>
    </div></div>`;
}

export function unlockEmail(name: string, email: string, course: string) {
  return `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#243b36">
    <div style="background:#1aa88e;color:#fff;padding:22px;border-radius:14px 14px 0 0">
      <h2 style="margin:0">ZiZi Chinese · 字字</h2></div>
    <div style="border:1px solid #e4efe9;border-top:none;padding:24px;border-radius:0 0 14px 14px">
      <p>Chào ${name || "bạn"}, bạn vừa mở khoá thành công <b>${course}</b>! 🎉</p>
      <p>Khoá học đã được thêm vào tài khoản <b>${email}</b> sẵn có của bạn. Đăng nhập như bình thường để vào học:</p>
      <p style="text-align:center;margin:22px 0">
        <a href="${SITE_URL}/#dang-nhap" style="background:#1aa88e;color:#fff;text-decoration:none;padding:12px 26px;border-radius:999px;font-weight:700">Đăng nhập & vào học →</a></p>
      <p style="font-size:13px;color:#5b726b">Quên mật khẩu? Dùng "Quên mật khẩu" ở trang đăng nhập. Cần hỗ trợ, trả lời email này hé.</p>
    </div></div>`;
}

export function resetEmail(link: string) {
  return `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#243b36">
    <div style="background:#1aa88e;color:#fff;padding:22px;border-radius:14px 14px 0 0"><h2 style="margin:0">ZiZi Chinese · 字字</h2></div>
    <div style="border:1px solid #e4efe9;border-top:none;padding:24px;border-radius:0 0 14px 14px">
      <p>Bạn vừa yêu cầu <b>đặt lại mật khẩu</b> cho tài khoản ZiZi Chinese.</p>
      <p style="text-align:center;margin:22px 0"><a href="${link}" style="background:#1aa88e;color:#fff;text-decoration:none;padding:12px 26px;border-radius:999px;font-weight:700">Đặt mật khẩu mới →</a></p>
      <p style="font-size:13px;color:#5b726b">Link có hạn trong ~1 giờ. Nếu bạn không yêu cầu, bỏ qua email này — mật khẩu của bạn không thay đổi.</p>
    </div></div>`;
}

export function inviteEmail(name: string, roleLabel: string, items: string[], link: string) {
  const list = items.length
    ? `<ul style="margin:10px 0 0;padding-left:18px">${items.map((x) => `<li style="margin:3px 0">${x}</li>`).join("")}</ul>`
    : "<p style='margin:8px 0 0'>Toàn quyền quản trị.</p>";
  return `<div style="font-family:Arial,sans-serif;max-width:580px;margin:auto;color:#243b36">
    <div style="background:#1aa88e;color:#fff;padding:22px;border-radius:14px 14px 0 0"><h2 style="margin:0">ZiZi Chinese · 字字</h2></div>
    <div style="border:1px solid #e4efe9;border-top:none;padding:24px;border-radius:0 0 14px 14px">
      <p>Xin chào ${name || "bạn"},</p>
      <p>Bạn vừa được cấp quyền <b>${roleLabel}</b> trên hệ thống quản trị ZiZi Chinese.</p>
      <p style="margin:14px 0 4px"><b>Những phần bạn được truy cập:</b></p>
      ${list}
      <p style="text-align:center;margin:24px 0"><a href="${link}" style="background:#1aa88e;color:#fff;text-decoration:none;padding:12px 26px;border-radius:999px;font-weight:700">Đăng nhập quản trị →</a></p>
      <p style="font-size:13px;color:#5b726b">Đăng nhập bằng chính email này. Nếu chưa có mật khẩu, bấm "Quên mật khẩu" ở trang đăng nhập để đặt mật khẩu mới.</p>
    </div></div>`;
}
