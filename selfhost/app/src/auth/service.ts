// Lớp dữ liệu auth: user, phiên (refresh token), token dùng 1 lần. Dùng pool quyền chủ.
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { pool } from '../lib/db.js';
import { signAccessToken } from '../lib/jwt.js';
import { config } from '../config.js';
import { AuthError, grantError, randomToken, sha256 } from './util.js';

export type DbUser = {
  id: string; aud: string | null; role: string | null; email: string | null;
  encrypted_password: string | null; email_confirmed_at: Date | null;
  recovery_sent_at: Date | null; last_sign_in_at: Date | null;
  raw_app_meta_data: Record<string, any> | null; raw_user_meta_data: Record<string, any> | null;
  banned_until: Date | null; created_at: Date | null; updated_at: Date | null;
};
type Q = Pick<pg.PoolClient, 'query'>;

export const REFRESH_TTL_DAYS = 90;
export const REUSE_INTERVAL_S = 10; // như GoTrue: cho phép dùng lại refresh token trong 10 giây (nhiều tab)
export const BCRYPT_COST = 10;

export const hashPassword = (p: string) => bcrypt.hash(p, BCRYPT_COST);
export async function checkPassword(p: string, hash: string | null): Promise<boolean> {
  if (!hash || !/^\$2[abxy]\$/.test(hash)) return false;
  try { return await bcrypt.compare(p, hash); } catch { return false; }
}
// Băm giả để thời gian phản hồi giống nhau khi email không tồn tại
const DUMMY_HASH = bcrypt.hashSync('dummy-password-zizi', BCRYPT_COST);
export const dummyCompare = (p: string) => bcrypt.compare(p, DUMMY_HASH).catch(() => false);

export function validatePassword(p: unknown): string {
  if (typeof p !== 'string' || p.length < 6) {
    throw new AuthError(422, 'weak_password', 'Password should be at least 6 characters.', { weak_password: { reasons: ['length'] } });
  }
  if (Buffer.byteLength(p) > 72) throw new AuthError(422, 'validation_failed', 'Password cannot be longer than 72 characters');
  return p;
}

export const isBanned = (u: DbUser) => !!u.banned_until && new Date(u.banned_until).getTime() > Date.now();

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('begin');
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function getUserById(id: string, c: Q = pool): Promise<DbUser | null> {
  const r = await c.query('select * from auth.users where id = $1', [id]);
  return r.rows[0] ?? null;
}
export async function getUserByEmail(email: string, c: Q = pool): Promise<DbUser | null> {
  const r = await c.query('select * from auth.users where lower(email) = lower($1) order by created_at limit 1', [email]);
  return r.rows[0] ?? null;
}

/** Tạo user + identity email (như GoTrue). Trigger DB tự tạo public.profiles. */
export async function insertUser(c: Q, o: {
  email: string; passwordHash: string | null; confirmed: boolean; userMeta?: Record<string, unknown>;
  appMeta?: Record<string, unknown>; identity?: { provider: string; providerId?: string; data?: Record<string, unknown> } | null;
}): Promise<DbUser> {
  const id = randomUUID();
  const appMeta = o.appMeta ?? { provider: 'email', providers: ['email'] };
  const r = await c.query(
    `insert into auth.users (id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
     values ($1, 'authenticated', 'authenticated', $2, $3, ${o.confirmed ? 'now()' : 'null'}, $4, $5) returning *`,
    [id, o.email, o.passwordHash, JSON.stringify(appMeta), JSON.stringify(o.userMeta ?? {})]);
  const ident = o.identity === undefined ? { provider: 'email' } : o.identity;
  if (ident) {
    const data = ident.data ?? { sub: id, email: o.email, email_verified: o.confirmed, phone_verified: false };
    await c.query(
      `insert into auth.identities (user_id, provider, provider_id, identity_data) values ($1, $2, $3, $4)
       on conflict (provider, provider_id) do nothing`,
      [id, ident.provider, ident.providerId ?? id, JSON.stringify(data)]);
  }
  return r.rows[0];
}

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : undefined);

/** JSON user giống GoTrue. */
export async function userJson(u: DbUser, c: Q = pool) {
  const ids = await c.query('select * from auth.identities where user_id = $1 order by created_at', [u.id]);
  let identities = ids.rows.map((i: any) => ({
    identity_id: i.id, id: i.provider_id, user_id: i.user_id,
    identity_data: i.identity_data ?? {}, provider: i.provider,
    last_sign_in_at: iso(i.created_at), created_at: iso(i.created_at), updated_at: iso(i.created_at),
    email: i.identity_data?.email ?? u.email,
  }));
  // User nhập từ Supabase có thể thiếu identities: dựng identity email ảo
  if (!identities.length && u.encrypted_password) {
    identities = [{
      identity_id: u.id, id: u.id, user_id: u.id,
      identity_data: { sub: u.id, email: u.email, email_verified: !!u.email_confirmed_at, phone_verified: false },
      provider: 'email', last_sign_in_at: iso(u.created_at), created_at: iso(u.created_at), updated_at: iso(u.created_at),
      email: u.email,
    }];
  }
  const out: Record<string, unknown> = {
    id: u.id,
    aud: u.aud || 'authenticated',
    role: u.role || 'authenticated',
    email: u.email ?? '',
    email_confirmed_at: iso(u.email_confirmed_at),
    phone: '',
    confirmed_at: iso(u.email_confirmed_at),
    recovery_sent_at: iso(u.recovery_sent_at),
    last_sign_in_at: iso(u.last_sign_in_at),
    app_metadata: u.raw_app_meta_data ?? {},
    user_metadata: u.raw_user_meta_data ?? {},
    identities,
    created_at: iso(u.created_at),
    updated_at: iso(u.updated_at),
    is_anonymous: false,
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

async function accessToken(u: DbUser, sessionId: string, method: string) {
  const now = Math.floor(Date.now() / 1000);
  return signAccessToken({ id: u.id, email: u.email }, {
    aud: u.aud || 'authenticated',
    role: 'authenticated',
    phone: '',
    app_metadata: u.raw_app_meta_data ?? {},
    user_metadata: u.raw_user_meta_data ?? {},
    aal: 'aal1',
    amr: [{ method, timestamp: now }],
    session_id: sessionId,
    is_anonymous: false,
  });
}
async function insertRefresh(c: Q, userId: string, sessionId: string): Promise<string> {
  const rt = randomToken(32);
  // cột parent = session id (họ token): đăng xuất/phát hiện dùng lại theo cả họ
  await c.query(
    `insert into auth.refresh_tokens (token_hash, user_id, parent, expires_at) values ($1, $2, $3, now() + ($4 || ' days')::interval)`,
    [sha256(rt), userId, sessionId, String(REFRESH_TTL_DAYS)]);
  return rt;
}
async function sessionPayload(c: Q, u: DbUser, sessionId: string, refreshToken: string, method: string) {
  const { token, exp } = await accessToken(u, sessionId, method);
  return {
    access_token: token,
    token_type: 'bearer',
    expires_in: config.jwtExpSeconds,
    expires_at: exp,
    refresh_token: refreshToken,
    user: await userJson(u, c),
  };
}
export type SessionPayload = Awaited<ReturnType<typeof sessionPayload>>;

/** Tạo phiên mới (đăng nhập), cập nhật last_sign_in_at. */
export async function createSession(c: Q, user: DbUser, method = 'password'): Promise<SessionPayload> {
  const r = await c.query('update auth.users set last_sign_in_at = now() where id = $1 returning *', [user.id]);
  const u: DbUser = r.rows[0] ?? user;
  const sid = randomUUID();
  const rt = await insertRefresh(c, u.id, sid);
  return sessionPayload(c, u, sid, rt, method);
}

/** Đổi refresh token (xoay vòng). Dùng lại token đã thu hồi ngoài 10s → thu hồi cả phiên. */
export async function refreshSession(refreshToken: string): Promise<SessionPayload> {
  if (!refreshToken || typeof refreshToken !== 'string') throw grantError('refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found');
  const res = await tx(async (c) => {
    const r = await c.query('select * from auth.refresh_tokens where token_hash = $1 for update', [sha256(refreshToken)]);
    const row = r.rows[0];
    if (!row || new Date(row.expires_at).getTime() <= Date.now()) {
      return { err: grantError('refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found') };
    }
    const sid: string = row.parent || randomUUID();
    if (row.revoked) {
      const recent = await c.query(
        `select 1 from auth.refresh_tokens where parent = $1 and not revoked and created_at > now() - ($2 || ' seconds')::interval limit 1`,
        [sid, String(REUSE_INTERVAL_S)]);
      if (!recent.rowCount) {
        await c.query('update auth.refresh_tokens set revoked = true where parent = $1', [sid]);
        return { err: grantError('refresh_token_already_used', 'Invalid Refresh Token: Already Used') };
      }
    } else {
      await c.query('update auth.refresh_tokens set revoked = true where id = $1', [row.id]);
    }
    const u = await getUserById(row.user_id, c);
    if (!u) return { err: grantError('user_not_found', 'Invalid Refresh Token: User Not Found') };
    if (isBanned(u)) return { err: grantError('user_banned', 'User is banned') };
    const rt = await insertRefresh(c, u.id, sid);
    return { ok: await sessionPayload(c, u, sid, rt, 'token_refresh') };
  });
  if ('err' in res && res.err) throw res.err;
  return (res as any).ok;
}

/** Phiên còn sống? (còn refresh token chưa thu hồi trong họ session_id) */
export async function sessionAlive(sessionId: string): Promise<boolean> {
  const r = await pool.query(
    'select 1 from auth.refresh_tokens where parent = $1 and not revoked and expires_at > now() limit 1', [sessionId]);
  return !!r.rowCount;
}

export async function revokeSessions(userId: string, scope: 'global' | 'local' | 'others', sessionId?: string, c: Q = pool) {
  if (scope === 'global' || !sessionId) {
    await c.query('update auth.refresh_tokens set revoked = true where user_id = $1 and not revoked', [userId]);
  } else if (scope === 'local') {
    await c.query('update auth.refresh_tokens set revoked = true where user_id = $1 and parent = $2 and not revoked', [userId, sessionId]);
  } else {
    await c.query('update auth.refresh_tokens set revoked = true where user_id = $1 and parent is distinct from $2 and not revoked', [userId, sessionId]);
  }
}

// ---------- Token dùng 1 lần (recovery / invite) ----------
export async function createOneTimeToken(userId: string, kind: 'recovery' | 'invite', ttlSeconds: number, c: Q = pool): Promise<string> {
  const t = randomToken(32);
  await c.query(
    `insert into auth.one_time_tokens (token_hash, user_id, kind, expires_at) values ($1, $2, $3, now() + ($4 || ' seconds')::interval)`,
    [sha256(t), userId, kind, String(ttlSeconds)]);
  if (kind === 'recovery') await c.query('update auth.users set recovery_sent_at = now() where id = $1', [userId]);
  return t;
}
/** Dùng token: chỉ 1 lần, chưa hết hạn. Trả user_id hoặc null. */
export async function consumeOneTimeToken(c: Q, token: string, kind: string): Promise<string | null> {
  if (!token) return null;
  const r = await c.query(
    `update auth.one_time_tokens set used_at = now()
     where token_hash = $1 and kind = $2 and used_at is null and expires_at > now() returning user_id`,
    [sha256(token), kind]);
  const uid = r.rows[0]?.user_id ?? null;
  if (uid) {
    // như GoTrue: vô hiệu các link recovery/invite khác của user
    await c.query(`update auth.one_time_tokens set used_at = now() where user_id = $1 and kind in ('recovery','invite') and used_at is null`, [uid]);
  }
  return uid;
}

export function verifyLink(token: string, type: 'recovery' | 'invite', redirectTo: string) {
  return `${config.siteUrl}/auth/v1/verify?token=${encodeURIComponent(token)}&type=${type}&redirect_to=${encodeURIComponent(redirectTo)}`;
}
export const RECOVERY_TTL_S = 3600;
export const INVITE_TTL_S = 86400;
