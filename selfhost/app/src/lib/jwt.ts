import { SignJWT, jwtVerify } from 'jose';
import { config } from '../config.js';

const key = () => new TextEncoder().encode(config.jwtSecret);

export type Claims = { sub?: string; role: string; email?: string; aud?: string; exp?: number; [k: string]: unknown };

// JWT HS256 cùng khoá với PostgREST → PostgREST áp RLS theo sub/role
export async function signAccessToken(user: { id: string; email: string | null }, extra: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + config.jwtExpSeconds;
  const token = await new SignJWT({ role: 'authenticated', email: user.email, aud: 'authenticated', ...extra })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(user.id).setIssuedAt(now).setExpirationTime(exp).sign(key());
  return { token, exp };
}
export async function signRoleToken(role: 'anon' | 'service_role') {
  return new SignJWT({ role }).setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt().setExpirationTime('10y').sign(key());
}
export async function verifyToken(token: string): Promise<Claims | null> {
  try {
    const { payload } = await jwtVerify(token, key(), { algorithms: ['HS256'] });
    return payload as Claims;
  } catch { return null; }
}
// Lấy user từ header Authorization: Bearer <jwt>. Khoá anon cũ của Supabase (ký khoá khác) → null = khách.
export async function userFromAuthHeader(h?: string): Promise<Claims | null> {
  const t = (h || '').replace(/^Bearer\s+/i, '').trim();
  if (!t) return null;
  const c = await verifyToken(t);
  return c && c.sub && c.role === 'authenticated' ? c : null;
}
