// Tiện ích HTTP chung cho các "Edge Function" chạy trên Fastify — giữ nguyên CORS như bản Supabase.
import type { FastifyReply, FastifyRequest } from 'fastify';

export const CORS_GET_POST = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
};
export const CORS_POST = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
export type Cors = Record<string, string>;

export function sendJson(reply: FastifyReply, body: unknown, status = 200, cors: Cors | null = null) {
  reply.code(status).header('Content-Type', 'application/json');
  if (cors) reply.headers(cors);
  return reply.send(JSON.stringify(body));
}

// Trả lời preflight y như bản cũ: `new Response("ok", { headers: cors })`
export function sendOptionsOk(reply: FastifyReply, cors: Cors) {
  return reply.code(200).headers(cors).header('Content-Type', 'text/plain;charset=UTF-8').send('ok');
}

// Tương đương `await req.json().catch(() => ({}))`: body thô (string) → JSON, lỗi → {}.
export function jsonBody(req: FastifyRequest): any {
  const raw = req.body;
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'string') return raw;           // đã được parse sẵn
  try { return JSON.parse(raw); } catch { return {}; }
}

export function header(req: FastifyRequest, name: string): string {
  const v = req.headers[name.toLowerCase()];
  return Array.isArray(v) ? v.join(', ') : (v || '');
}
