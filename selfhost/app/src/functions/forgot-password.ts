// forgot-password — gửi link đặt lại mật khẩu qua Resend (port 1:1).
// Luôn trả {ok:true} (trừ email sai định dạng) để không lộ email nào có tài khoản.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { sendMail } from '../lib/mail.js';
import { resetEmail } from '../lib/templates.js';
import { generateRecoveryLink } from '../auth/admin.js';
import { CORS_POST as cors, jsonBody, sendJson, sendOptionsOk } from './http.js';

export async function forgotPasswordHandler(req: FastifyRequest, reply: FastifyReply) {
  if (req.method === 'OPTIONS') return sendOptionsOk(reply, cors);
  if (req.method !== 'POST') return sendJson(reply, { error: 'method' }, 405, cors);
  try {
    const { email } = jsonBody(req);
    const mail = String(email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) return sendJson(reply, { error: 'email_invalid', message: 'Email không hợp lệ.' }, 400, cors);

    let link: string | null = null;
    try { link = await generateRecoveryLink(mail, config.siteUrl); }
    catch (e) { req.log.error({ err: e }, 'forgot-password: generateRecoveryLink lỗi'); }
    // Không lộ email có tồn tại hay không
    if (!link) return sendJson(reply, { ok: true }, 200, cors);

    if (config.resendKey) {
      const r = await sendMail(mail, 'Đặt lại mật khẩu ZiZi Chinese', resetEmail(link));
      if (!r.ok) req.log.warn({ status: r.status, error: r.error }, 'forgot-password: gửi mail lỗi');
    }
    return sendJson(reply, { ok: true }, 200, cors);
  } catch (e) {
    return sendJson(reply, { error: 'server', message: String(e) }, 500, cors);
  }
}
