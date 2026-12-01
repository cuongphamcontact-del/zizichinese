// Gửi email qua Resend — giữ nguyên cách gửi của Edge Function cũ (POST api.resend.com/emails).
// RESEND_API_URL đổi được để kiểm thử với máy chủ giả.
import { config } from '../config.js';

export type MailResult = { ok: boolean; status?: number; error?: string };

export async function sendMail(to: string, subject: string, html: string): Promise<MailResult> {
  if (!config.resendKey) return { ok: false, error: 'no_resend_key' };
  try {
    const r = await fetch(config.resendApiUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: config.mailFrom, to, subject, html }),
    });
    if (!r.ok) return { ok: false, status: r.status, error: (await r.text().catch(() => '')).slice(0, 300) };
    return { ok: true, status: r.status };
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 200) };
  }
}
