// order-status — trang thanh toán hỏi "đơn này đã thanh toán chưa?" (port 1:1).
// Chỉ trả tối thiểu (status, variant) theo mã đơn — không lộ thông tin khách.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { one } from '../lib/db.js';
import { CORS_GET_POST as cors, sendJson, sendOptionsOk } from './http.js';

export async function orderStatusHandler(req: FastifyRequest, reply: FastifyReply) {
  if (req.method === 'OPTIONS') return sendOptionsOk(reply, cors);
  try {
    const raw = (req.query as Record<string, unknown> | undefined)?.code;
    const code = String((Array.isArray(raw) ? raw[0] : raw) || '').trim().toUpperCase();
    if (!code) return sendJson(reply, { error: 'code_required' }, 400, cors);

    let data: { status: string; variant: string } | null;
    try {
      data = await one(`select status::text as status, variant::text as variant from orders where code = $1 limit 1`, [code]);
    } catch (e: any) {
      return sendJson(reply, { error: 'server', message: e?.message }, 500, cors);
    }
    if (!data) return sendJson(reply, { error: 'not_found' }, 404, cors);
    return sendJson(reply, { ok: true, status: data.status, variant: data.variant }, 200, cors);
  } catch (e) {
    return sendJson(reply, { error: 'server', message: String(e) }, 500, cors);
  }
}
