// staff-invite — chủ shop (role=admin) phân quyền nhân viên + gửi email thông báo (port 1:1).
// KHÁC bản cũ:
//  - Xác thực bằng JWT của máy chủ mình (userFromAuthHeader) thay vì supabase.auth.getUser.
//  - Không còn bộ gửi mail của Supabase → khi TẠO MỚI tài khoản, tự gửi thêm mail
//    "Đặt mật khẩu ZiZi Chinese" (resetEmail + link mời).
//  - Link quản trị: SITE_URL + '/quantri' (trước là SITE_URL + '#quantri').
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { one, pool } from '../lib/db.js';
import { userFromAuthHeader } from '../lib/jwt.js';
import { sendMail } from '../lib/mail.js';
import { inviteEmail, resetEmail } from '../lib/templates.js';
import { inviteUser } from '../auth/admin.js';
import { CORS_POST as cors, header, jsonBody, sendJson, sendOptionsOk } from './http.js';

// Upsert hồ sơ với claim của người gọi (admin) để trigger protect_profile_role (dựa trên is_admin())
// cho phép đổi role — kết nối chủ DB không có auth.uid() nên trigger sẽ giữ nguyên role cũ.
async function upsertProfile(callerId: string, p: { id: string; email: string; full_name: string | null; role: string; perms: string[] }) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`,
      [JSON.stringify({ sub: callerId, role: 'authenticated' }), callerId]);
    await c.query(
      `insert into profiles (id, email, full_name, role, perms) values ($1, $2, $3, $4, $5::jsonb)
       on conflict (id) do update set email = excluded.email, full_name = excluded.full_name,
         role = excluded.role, perms = excluded.perms`,
      [p.id, p.email, p.full_name, p.role, JSON.stringify(p.perms)],
    );
    await c.query('commit');
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function staffInviteHandler(req: FastifyRequest, reply: FastifyReply) {
  if (req.method === 'OPTIONS') return sendOptionsOk(reply, cors);
  if (req.method !== 'POST') return sendJson(reply, { error: 'method' }, 405, cors);
  try {
    // 1) Xác minh người gọi là CHỦ
    const authHeader = header(req, 'authorization');
    if (!authHeader) return sendJson(reply, { error: 'unauthorized' }, 401, cors);
    const caller = await userFromAuthHeader(authHeader);
    if (!caller?.sub) return sendJson(reply, { error: 'unauthorized' }, 401, cors);
    const me = await one<{ role: string }>(`select role from profiles where id = $1`, [caller.sub]);
    if (!me || me.role !== 'admin') return sendJson(reply, { error: 'forbidden', message: 'Chỉ chủ tài khoản mới được phân quyền.' }, 403, cors);

    // 2) Dữ liệu vào
    const body = jsonBody(req);
    const mail = String(body.email || '').trim().toLowerCase();
    const name = String(body.name || '').trim();
    const full = !!body.full;
    const perms: string[] = Array.isArray(body.perms) ? body.perms : [];
    const items: string[] = Array.isArray(body.permsText) ? body.permsText : [];
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) return sendJson(reply, { error: 'email_invalid', message: 'Email không hợp lệ.' }, 400, cors);
    const role = full ? 'admin' : 'staff';
    const permVal = full ? [] : perms;

    // 3) Tìm hồ sơ theo email, chưa có → mời (tạo user chưa có mật khẩu + gửi link đặt mật khẩu)
    let created = false;
    const prof = await one<{ id: string }>(`select id from profiles where lower(email) = $1 limit 1`, [mail]);
    let uid = prof?.id;
    if (!uid) {
      let inv: Awaited<ReturnType<typeof inviteUser>>;
      try { inv = await inviteUser(mail, config.siteUrl); }
      catch (e) { inv = { error: String((e as Error)?.message || e) }; }
      if ('error' in inv || !inv.user?.id) {
        return sendJson(reply, { error: 'invite_failed', message: 'Không tạo được tài khoản nhân viên: ' + (('error' in inv && inv.error) || '') }, 400, cors);
      }
      uid = inv.user.id;
      created = true;
      // Thay cho mail mời của Supabase: gửi link đặt mật khẩu
      if (config.resendKey && inv.link) {
        const r = await sendMail(mail, 'Đặt mật khẩu ZiZi Chinese', resetEmail(inv.link));
        if (!r.ok) req.log.warn({ status: r.status, error: r.error }, 'staff-invite: gửi mail đặt mật khẩu lỗi');
      }
    }

    // 4) Đặt role + perms
    try {
      await upsertProfile(caller.sub, { id: uid, email: mail, full_name: name || null, role, perms: permVal });
    } catch (e: any) {
      return sendJson(reply, { error: 'update_failed', message: e?.message || String(e) }, 400, cors);
    }

    // 5) Email thông báo
    let mailSent = false, mailError = '';
    if (config.resendKey) {
      const r = await sendMail(mail, 'Bạn được cấp quyền quản trị ZiZi Chinese',
        inviteEmail(name, full ? 'Quản trị viên (toàn quyền)' : 'Nhân viên hỗ trợ', items, `${config.siteUrl}/quantri`));
      if (r.ok) mailSent = true;
      else if (r.status) mailError = 'Resend ' + r.status + ': ' + String(r.error || '').slice(0, 300);
      else mailError = String(r.error || '');
    } else {
      mailError = 'Chưa khai báo RESEND_API_KEY trong file .env của máy chủ.';
    }
    return sendJson(reply, { ok: true, created, role, mailSent, mailError }, 200, cors);
  } catch (e) {
    return sendJson(reply, { error: 'server', message: String(e) }, 500, cors);
  }
}
