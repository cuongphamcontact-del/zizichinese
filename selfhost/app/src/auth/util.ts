// Tiện ích chung cho module auth (tương thích GoTrue của Supabase).
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

/** Lỗi theo định dạng GoTrue (auth-js đọc header X-Supabase-Api-Version + body.code → AuthApiError). */
export class AuthError extends Error {
  constructor(public status: number, public code: string, message: string, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}
export function sendAuthError(reply: FastifyReply, e: AuthError) {
  return reply
    .code(e.status)
    .header('X-Supabase-Api-Version', '2024-01-01')
    .send({ code: e.code, error_code: e.code, msg: e.message, message: e.message, ...e.extra });
}
/** Lỗi cho grant /token: thêm error/error_description như GoTrue cũ (OAuth2). */
export const grantError = (code: string, msg: string) =>
  new AuthError(400, code, msg, { error: 'invalid_grant', error_description: msg });

export const normEmail = (e: unknown) => String(e ?? '').trim().toLowerCase();
export const EMAIL_RX = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Origin của chính request (sau tunnel: X-Forwarded-Proto/Host vì trustProxy). */
export function requestOrigin(req: FastifyRequest): string {
  return `${req.protocol}://${req.host}`;
}
/** Chỉ cho phép chuyển hướng về cùng origin với SITE_URL hoặc chính request (chặn open redirect). */
export function safeRedirect(req: FastifyRequest | null, redirectTo: unknown): string {
  const fallback = config.siteUrl;
  if (typeof redirectTo !== 'string' || !redirectTo) return fallback;
  let u: URL;
  try { u = new URL(redirectTo); } catch { return fallback; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return fallback;
  const allowed = new Set<string>();
  try { allowed.add(new URL(config.siteUrl).origin); } catch { /* bỏ qua */ }
  if (req) { try { allowed.add(new URL(requestOrigin(req)).origin); } catch { /* bỏ qua */ } }
  if (!allowed.has(u.origin)) return fallback;
  u.hash = '';
  return u.toString();
}
/** Gắn tham số vào fragment như GoTrue implicit flow. */
export function withHash(base: string, params: Record<string, string | number>): string {
  const b = base.split('#')[0];
  const h = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
  return `${b}#${h}`;
}

/** Bộ giới hạn tần suất đơn giản trong bộ nhớ (cửa sổ cố định). */
export class RateLimiter {
  private hits = new Map<string, { n: number; reset: number }>();
  constructor(public max: number, public windowMs: number) {}
  /** true = được phép */
  take(key: string): boolean {
    const now = Date.now();
    if (this.hits.size > 10000) for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k);
    const h = this.hits.get(key);
    if (!h || h.reset <= now) { this.hits.set(key, { n: 1, reset: now + this.windowMs }); return true; }
    h.n++;
    return h.n <= this.max;
  }
  reset() { this.hits.clear(); }
}
