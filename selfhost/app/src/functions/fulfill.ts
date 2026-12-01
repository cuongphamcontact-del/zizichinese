// fulfillOrder — phần "tiền đã về" của sepay-webhook, tách riêng để công cụ admin dùng lại.
// Hành vi 1:1 với bản Supabase: tạo/tìm tài khoản → đánh dấu 'paid' → CAPI Purchase →
// cấp quyền học (trừ bản cứng) → gửi email (tài khoản mới / mở khoá).
// KHÁC bản cũ: chạy trong transaction có `select ... for update` trên đơn → 2 webhook
// đồng thời cho cùng 1 đơn không thể cùng cấp quyền / gửi mail 2 lần.
import { config } from '../config.js';
import { one, pool } from '../lib/db.js';
import { sendMail } from '../lib/mail.js';
import { credEmail, unlockEmail } from '../lib/templates.js';
import { adminCreateUser, findUserByEmail } from '../auth/admin.js';
import { sendCapiPurchase } from './capi.js';
import { courseNameFromItems, genPassword } from './pricing.js';

export type FulfillResult = {
  status: 'paid' | 'already_paid' | 'not_found';
  orderId: string;
  userId: string | null;
  newUser: boolean;
  enrolled: number;
  notes: string[];
};

export type FulfillOptions = {
  txnId?: string | null;
  log?: (n: string) => void;       // nhận từng ghi chú (giống `log` của webhook cũ)
};

/** Gửi mail + ghi chú y như hàm sendMail cũ trong sepay-webhook. */
export async function sendMailLogged(to: string, subject: string, html: string, log: (n: string) => void) {
  if (!config.resendKey) { log('no_resend_key:mail_skipped'); return; }
  const r = await sendMail(to, subject, html);
  if (r.ok) log('mail_sent');
  else if (r.status) log('mail_fail:' + r.status + ':' + String(r.error || '').slice(0, 120));
  else log('mail_err:' + String(r.error || '').slice(0, 120));
}

const ORDER_COLS = `id, code, status::text as status, amount, customer_email, customer_name, product_id,
  variant::text as variant, items, fbp, fbc, client_ua, client_ip, event_source_url`;

export async function fulfillOrder(orderId: string, opts: FulfillOptions = {}): Promise<FulfillResult> {
  const notes: string[] = [];
  const log = (n: string) => { notes.push(n); opts.log?.(n); };
  const txnId = opts.txnId ?? null;
  const res: FulfillResult = { status: 'paid', orderId, userId: null, newUser: false, enrolled: 0, notes };

  let order: any;
  let userId: string | null = null;
  let newPass: string | null = null;
  let enrolledCount = 0;
  let items: any[] = [];

  const c = await pool.connect();
  try {
    await c.query('begin');
    // Khoá dòng đơn: webhook thứ 2 chờ ở đây, rồi thấy 'paid' → dừng.
    order = (await c.query(`select ${ORDER_COLS} from orders where id = $1 for update`, [orderId])).rows[0];
    if (!order) { await c.query('rollback'); res.status = 'not_found'; return res; }
    if (order.status === 'paid') { await c.query('rollback'); log('order_already_paid'); res.status = 'already_paid'; return res; }

    const email = String(order.customer_email || '').toLowerCase();
    const fullName = order.customer_name || '';

    // --- Tạo / tìm tài khoản học viên ---
    if (email) {
      newPass = genPassword();
      const created = await adminCreateUser({ email, password: newPass, emailConfirm: true, userMetadata: { full_name: fullName } });
      if ('user' in created && created.user) {
        userId = created.user.id; log('user_created');
      } else {
        // Đã có tài khoản → KHÔNG đổi mật khẩu, chỉ tìm id qua profiles
        newPass = null;
        log('user_exists:' + String((created as { error?: string }).error || '').slice(0, 60));
        const prof = (await c.query(`select id from profiles where lower(email) = $1 limit 1`, [email])).rows[0];
        userId = prof?.id || null;
        if (!userId) {
          // Dự phòng: hồ sơ thiếu email → tìm thẳng trong auth.users
          try { userId = (await findUserByEmail(email))?.id || null; } catch { /* giữ null như bản cũ */ }
        }
      }
    }
    res.userId = userId;
    res.newUser = !!newPass;

    // --- Đánh dấu đơn đã thanh toán ---
    await c.query(
      `update orders set status = 'paid', paid_at = now(), sepay_txn_id = coalesce($2, sepay_txn_id), user_id = $3 where id = $1`,
      [order.id, txnId, userId],
    );

    // --- Danh sách món (giỏ hàng) ---
    items = (Array.isArray(order.items) && order.items.length)
      ? order.items
      : [{ product_id: order.product_id, variant: order.variant, name: null }];

    // --- Cấp quyền học cho TẤT CẢ món (trừ bản cứng = chỉ giao hàng). Combo: cấp đúng product combo như bản cũ. ---
    if (userId) {
      for (const it of items) {
        if (!it.product_id || it.variant === 'hard') continue;
        await c.query('savepoint enr');
        try {
          await c.query(
            `insert into enrollments (user_id, product_id, order_id, granted_by) values ($1, $2, $3, 'purchase')
             on conflict (user_id, product_id) do nothing`,
            [userId, it.product_id, order.id],
          );
          await c.query('release savepoint enr');
          enrolledCount++;
        } catch {
          await c.query('rollback to savepoint enr');   // giống bản cũ: lỗi 1 món thì bỏ qua món đó
        }
      }
    }
    await c.query('commit');
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }

  // Ghi chú theo đúng thứ tự bản cũ: order_paid → capi → enrolled → mail
  log('order_paid');
  await sendCapiPurchase(order, log);
  if (userId) log('enrolled:' + enrolledCount);
  res.enrolled = enrolledCount;

  // --- Tên khoá cho email ---
  let course = courseNameFromItems(items) || 'khoá học ZiZi';
  if (!courseNameFromItems(items) && order.product_id) {
    const prod = await one<{ name: string }>(`select name from products where id = $1`, [order.product_id]);
    if (prod?.name) course = prod.name;
  }
  const email = String(order.customer_email || '').toLowerCase();
  const fullName = order.customer_name || '';
  if (email) {
    if (newPass) await sendMailLogged(email, `✅ Tài khoản học "${course}" đã sẵn sàng`, credEmail(fullName, email, newPass, course), log);
    else await sendMailLogged(email, `✅ Đã mở khoá "${course}" cho tài khoản của bạn`, unlockEmail(fullName, email, course), log);
  }
  return res;
}
