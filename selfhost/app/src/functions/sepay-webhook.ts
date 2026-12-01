// sepay-webhook — SePay báo "tiền đã về" → tự kích hoạt học viên (port 1:1 từ supabase/functions/sepay-webhook).
// KHÁC bản cũ (bảo mật):
//  - So khoá bằng timingSafeEqual.
//  - Chưa cấu hình SEPAY_WEBHOOK_API_KEY → TỪ CHỐI tất cả (401) thay vì chấp nhận.
//  - Phần đánh dấu paid/cấp quyền/gửi mail chạy trong transaction khoá dòng đơn (xem fulfill.ts).
import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { one, q } from '../lib/db.js';
import { header, jsonBody } from './http.js';
import { extractOrderCode } from './pricing.js';
import { fulfillOrder } from './fulfill.js';

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();
export function keyMatches(presented: string, expected: string) {
  if (!expected) return false;
  // So sánh băm cùng độ dài → không lộ độ dài/khớp từng ký tự qua thời gian phản hồi
  return timingSafeEqual(digest(presented), digest(expected));
}

let warnedNoKey = false;

function sendJson(reply: FastifyReply, body: unknown, status = 200) {
  return reply.code(status).header('Content-Type', 'application/json').send(JSON.stringify(body));
}

export async function sepayWebhookHandler(req: FastifyRequest, reply: FastifyReply) {
  if (req.method !== 'POST') return reply.code(405).header('Content-Type', 'text/plain;charset=UTF-8').send('method');

  const notes: string[] = [];
  const log = (n: string) => notes.push(n);
  let payload: any = {};
  let matched: string | null = null;

  try {
    // --- Xác thực SePay: Authorization: Apikey <key> (chấp nhận cả Bearer) ---
    const expected = config.sepayWebhookKey;
    if (!expected) {
      if (!warnedNoKey) { req.log.warn('SEPAY_WEBHOOK_API_KEY chưa cấu hình → từ chối mọi webhook SePay'); warnedNoKey = true; }
      return sendJson(reply, { success: false, error: 'unauthorized' }, 401);
    }
    const auth = header(req, 'authorization');
    const presented = auth.replace(/^Apikey\s+/i, '').replace(/^Bearer\s+/i, '').trim();
    if (!keyMatches(presented, expected)) {
      return sendJson(reply, { success: false, error: 'unauthorized' }, 401);
    }

    payload = jsonBody(req);
    // SePay: { id, transferType:'in', transferAmount, content, code, referenceCode, gateway, ... }
    const type = payload.transferType || payload.transfer_type;
    const amount = Number(payload.transferAmount ?? payload.amount ?? 0);
    const content = String(payload.content ?? payload.description ?? '');
    // Chống xử lý trùng: id giao dịch SePay (referenceCode có thể rỗng nên chỉ là dự phòng)
    const txnId = String(payload.id ?? payload.referenceCode ?? '') || null;

    if (type && type !== 'in') { log('skip:not_incoming'); throw { soft: true }; }

    // --- Mã đơn: field 'code' SePay đã tách, sau đó regex trong nội dung ---
    const orderCode = extractOrderCode(payload, content);
    if (!orderCode) { log('no_order_code_in_content'); throw { soft: true }; }

    // --- Idempotency: giao dịch này xử lý rồi? ---
    if (txnId) {
      const dup = await one<{ id: string }>(`select id, status from orders where sepay_txn_id = $1 limit 1`, [txnId]);
      if (dup) { matched = dup.id; log('already_processed:' + txnId); throw { soft: true }; }
    }

    // --- Đơn theo mã ---
    const order = await one<{ id: string; status: string; amount: number }>(
      `select id, status::text as status, amount from orders where code = $1 limit 1`, [orderCode]);
    if (!order) { log('order_not_found:' + orderCode); throw { soft: true }; }
    matched = order.id;
    if (order.status === 'paid') { log('order_already_paid'); throw { soft: true }; }

    // --- Kiểm số tiền: phải >= số tiền đơn ---
    if (amount < order.amount) {
      await q(`update orders set status = 'review' where id = $1`, [order.id]);
      log(`underpaid:${amount}<${order.amount}`); throw { soft: true };
    }

    // --- Tạo tài khoản / paid / CAPI / cấp quyền / email (khoá dòng đơn) ---
    const r = await fulfillOrder(order.id, { txnId, log });
    if (r.status !== 'paid') throw { soft: true };   // webhook song song đã xử lý trước (order_already_paid)

    await insertLog(payload, matched, notes.join('; '));
    return sendJson(reply, { success: true });
  } catch (e: any) {
    // 'soft' = đã xử lý/bỏ qua hợp lệ → 200 để SePay không gọi lại mãi
    const soft = e && e.soft;
    if (!soft) req.log.error({ err: e }, 'sepay-webhook lỗi');
    try { await insertLog(payload, matched, notes.join('; ') + (soft ? '' : '; ERR:' + String(e).slice(0, 160))); } catch { /* ignore */ }
    return sendJson(reply, { success: soft ? true : false }, soft ? 200 : 500);
  }
}

async function insertLog(payload: unknown, matched: string | null, note: string) {
  await q(`insert into webhook_logs (provider, payload, matched_order, note) values ('sepay', $1::jsonb, $2, $3)`,
    [JSON.stringify(payload ?? null), matched, note]);
}
