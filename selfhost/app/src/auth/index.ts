// /auth/v1/* — thay Supabase GoTrue, cùng định dạng request/response mà supabase-js 2.45.4 dùng.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { verifyToken, type Claims } from '../lib/jwt.js';
import { sendMail } from '../lib/mail.js';
import { resetEmail } from '../lib/templates.js';
import {
  checkPassword, consumeOneTimeToken, createOneTimeToken, createSession, dummyCompare, getUserByEmail, getUserById,
  hashPassword, insertUser, isBanned, refreshSession, revokeSessions, sessionAlive, tx, userJson, validatePassword,
  verifyLink, RECOVERY_TTL_S, type DbUser,
} from './service.js';
import { AuthError, EMAIL_RX, RateLimiter, grantError, normEmail, safeRedirect, sendAuthError, withHash } from './util.js';
import { buildAuthorizeUrl, exchangeCode, googleEnabled, readState, signInWithGoogleClaims, OAuthFail, STATE_COOKIE } from './google.js';

const RATE_MAX = Number(process.env.AUTH_RATE_LIMIT || 10); // số request/phút/IP cho login, signup, recover
export const limiter = new RateLimiter(RATE_MAX, 60_000);
export const recoverEmailLimiter = new RateLimiter(1, 60_000); // 1 mail/phút/email như GoTrue

const OTP_EXPIRED_DESC = 'Email link is invalid or has expired';

function rateCheck(key: string, lim = limiter) {
  if (!lim.take(key)) throw new AuthError(429, 'over_request_rate_limit', 'Request rate limit reached');
}
function bearer(req: FastifyRequest) {
  return String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
}
/** Yêu cầu JWT hợp lệ của user + phiên còn sống (như GoTrue requireAuthentication). */
async function requireUser(req: FastifyRequest): Promise<{ claims: Claims; user: DbUser }> {
  const t = bearer(req);
  if (!t) throw new AuthError(401, 'no_authorization', 'This endpoint requires a Bearer token');
  const claims = await verifyToken(t);
  if (!claims) throw new AuthError(403, 'bad_jwt', 'invalid JWT: unable to parse or verify signature, token is expired or invalid');
  if (!claims.sub || claims.role !== 'authenticated') throw new AuthError(403, 'bad_jwt', 'invalid claim: missing sub claim');
  const sid = typeof claims.session_id === 'string' ? claims.session_id : '';
  if (sid && !(await sessionAlive(sid))) throw new AuthError(403, 'session_not_found', 'Session from session_id claim in JWT does not exist');
  const user = await getUserById(claims.sub);
  if (!user) throw new AuthError(403, 'user_not_found', 'User from sub claim in JWT does not exist');
  return { claims, user };
}
function parseCookies(h: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(h || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function implicitHash(s: { access_token: string; expires_at: number; expires_in: number; refresh_token: string }, type?: string) {
  const p: Record<string, string | number> = {
    access_token: s.access_token, expires_at: s.expires_at, expires_in: s.expires_in,
    refresh_token: s.refresh_token, token_type: 'bearer',
  };
  if (type) p.type = type;
  return p;
}
const redirectError = (reply: FastifyReply, to: string, code: string, desc: string, error = 'access_denied') =>
  reply.redirect(withHash(to, { error, error_code: code, error_description: desc }), 303);

export async function authPlugin(app: FastifyInstance) {
  // supabase-js gửi POST /logout với Content-Type json nhưng không có body → coi như {}
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const s = String(body || '').trim();
    if (!s) return done(null, {});
    try { done(null, JSON.parse(s)); } catch {
      done(Object.assign(new Error('Could not parse request body as JSON'), { statusCode: 400 }), undefined);
    }
  });
  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AuthError) return sendAuthError(reply, err);
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) req.log.error(err);
    return sendAuthError(reply, new AuthError(status, status === 500 ? 'unexpected_failure' : 'bad_json',
      status === 500 ? 'Internal server error' : err.message));
  });
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Supabase-Api-Version', '2024-01-01');
    reply.header('Cache-Control', 'no-store');
    return payload;
  });

  app.get('/auth/v1/health', async () => ({ version: 'zizi-selfhost', name: 'GoTrue', description: 'GoTrue-compatible auth' }));
  app.get('/auth/v1/settings', async () => ({
    external: { email: true, phone: false, google: googleEnabled() },
    disable_signup: false, mailer_autoconfirm: true, phone_autoconfirm: false, sms_provider: '', saml_enabled: false,
  }));

  // ---------- Đăng ký (autoconfirm ON như dự án Supabase hiện tại) ----------
  app.post('/auth/v1/signup', async (req) => {
    const b: any = req.body || {};
    rateCheck('signup:' + req.ip);
    const email = normEmail(b.email);
    if (!email) {
      if (b.phone) throw new AuthError(400, 'phone_provider_disabled', 'Phone signups are disabled');
      throw new AuthError(400, 'validation_failed', 'To signup, please provide your email');
    }
    if (!EMAIL_RX.test(email) || email.length > 255) throw new AuthError(400, 'validation_failed', 'Unable to validate email address: invalid format');
    const password = validatePassword(b.password);
    const data = b.data && typeof b.data === 'object' && !Array.isArray(b.data) ? b.data : {};
    const hash = await hashPassword(password);
    const session = await tx(async (c) => {
      if (await getUserByEmail(email, c)) return null;
      const u = await insertUser(c, { email, passwordHash: hash, confirmed: true, userMeta: data });
      return createSession(c, u, 'password');
    }).catch((e) => { if (e?.code === '23505') return null; throw e; });
    if (!session) throw new AuthError(422, 'user_already_exists', 'User already registered');
    return session;
  });

  // ---------- /token: password | refresh_token ----------
  app.post('/auth/v1/token', async (req) => {
    const grant = String((req.query as any)?.grant_type || '');
    const b: any = req.body || {};
    if (grant === 'password') {
      const email = normEmail(b.email);
      rateCheck('login:' + req.ip);
      if (email) rateCheck('login-email:' + email);
      const password = typeof b.password === 'string' ? b.password : '';
      if (!email) {
        if (b.phone) throw grantError('phone_provider_disabled', 'Phone logins are disabled');
        throw new AuthError(400, 'validation_failed', 'missing email or phone', { error: 'invalid_request', error_description: 'missing email or phone' });
      }
      const u = await getUserByEmail(email);
      const ok = u ? await checkPassword(password, u.encrypted_password) : await dummyCompare(password);
      if (!u || !ok) throw grantError('invalid_credentials', 'Invalid login credentials');
      if (!u.email_confirmed_at) throw grantError('email_not_confirmed', 'Email not confirmed');
      if (isBanned(u)) throw grantError('user_banned', 'User is banned');
      return tx((c) => createSession(c, u, 'password'));
    }
    if (grant === 'refresh_token') return refreshSession(b.refresh_token);
    throw new AuthError(400, 'validation_failed', 'unsupported_grant_type', { error: 'unsupported_grant_type', error_description: 'unsupported_grant_type' });
  });

  // ---------- /user ----------
  app.get('/auth/v1/user', async (req) => {
    const { user } = await requireUser(req);
    return userJson(user);
  });
  app.put('/auth/v1/user', async (req) => {
    const { claims, user } = await requireUser(req);
    const b: any = req.body || {};
    const sid = typeof claims.session_id === 'string' ? claims.session_id : undefined;
    if (b.phone) throw new AuthError(422, 'phone_provider_disabled', 'Phone updates are disabled');
    const updated = await tx(async (c) => {
      const cur = (await c.query('select * from auth.users where id = $1 for update', [user.id])).rows[0] as DbUser;
      const sets: string[] = []; const vals: unknown[] = [];
      const set = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
      if (b.data !== undefined && b.data !== null) {
        if (typeof b.data !== 'object' || Array.isArray(b.data)) throw new AuthError(400, 'validation_failed', 'Invalid user metadata');
        const meta: Record<string, unknown> = { ...(cur.raw_user_meta_data ?? {}) };
        for (const [k, v] of Object.entries(b.data)) { if (v === null) delete meta[k]; else meta[k] = v; }
        set('raw_user_meta_data', JSON.stringify(meta));
      }
      if (b.email !== undefined && b.email !== null && normEmail(b.email) !== normEmail(cur.email)) {
        const email = normEmail(b.email);
        if (!EMAIL_RX.test(email)) throw new AuthError(400, 'validation_failed', 'Unable to validate email address: invalid format');
        const other = await getUserByEmail(email, c);
        if (other && other.id !== cur.id) throw new AuthError(422, 'email_exists', 'A user with this email address has already been registered');
        set('email', email); // autoconfirm ON → đổi ngay
        await c.query(`update auth.identities set identity_data = coalesce(identity_data,'{}'::jsonb) || jsonb_build_object('email', $2::text)
                       where user_id = $1 and provider = 'email'`, [cur.id, email]);
      }
      if (b.password !== undefined && b.password !== null) {
        const p = validatePassword(b.password);
        if (cur.encrypted_password && await checkPassword(p, cur.encrypted_password)) {
          throw new AuthError(422, 'same_password', 'New password should be different from the old password.');
        }
        set('encrypted_password', await hashPassword(p));
        // như GoTrue: đổi mật khẩu → thu hồi các phiên khác, huỷ link recovery còn lại
        await revokeSessions(cur.id, 'others', sid, c);
        await c.query(`update auth.one_time_tokens set used_at = now() where user_id = $1 and kind in ('recovery','invite') and used_at is null`, [cur.id]);
      }
      if (!sets.length) return cur;
      sets.push('updated_at = now()');
      vals.push(cur.id);
      try {
        return (await c.query(`update auth.users set ${sets.join(', ')} where id = $${vals.length} returning *`, vals)).rows[0] as DbUser;
      } catch (e: any) {
        if (e?.code === '23505') throw new AuthError(422, 'email_exists', 'A user with this email address has already been registered');
        throw e;
      }
    });
    return userJson(updated);
  });

  // ---------- /logout?scope=global|local|others ----------
  app.post('/auth/v1/logout', async (req, reply) => {
    const { claims, user } = await requireUser(req);
    const s = String((req.query as any)?.scope || 'global');
    const scope = (['global', 'local', 'others'].includes(s) ? s : 'global') as 'global' | 'local' | 'others';
    await revokeSessions(user.id, scope, typeof claims.session_id === 'string' ? claims.session_id : undefined);
    return reply.code(204).send();
  });

  // ---------- /recover: luôn 200 {} (không lộ email có tồn tại) ----------
  app.post('/auth/v1/recover', async (req) => {
    const b: any = req.body || {};
    rateCheck('recover:' + req.ip);
    const email = normEmail(b.email);
    if (!email || !EMAIL_RX.test(email)) throw new AuthError(400, 'validation_failed', 'Unable to validate email address: invalid format');
    const redirectTo = safeRedirect(req, (req.query as any)?.redirect_to);
    if (recoverEmailLimiter.take('recover-email:' + email)) {
      // chạy nền để thời gian phản hồi không lộ email tồn tại
      void (async () => {
        const u = await getUserByEmail(email);
        if (!u) return;
        const t = await createOneTimeToken(u.id, 'recovery', RECOVERY_TTL_S);
        const r = await sendMail(u.email || email, 'Đặt lại mật khẩu ZiZi Chinese', resetEmail(verifyLink(t, 'recovery', redirectTo)));
        if (!r.ok) req.log.warn({ err: r.error, status: r.status }, 'recover mail failed');
      })().catch((e) => req.log.error(e, 'recover failed'));
    }
    return {};
  });

  // ---------- /verify (link trong email) → redirect với phiên trong hash ----------
  app.get('/auth/v1/verify', async (req, reply) => {
    const q: any = req.query || {};
    const to = safeRedirect(req, q.redirect_to);
    const type = String(q.type || '');
    if (type !== 'recovery' && type !== 'invite') return redirectError(reply, to, 'validation_failed', 'Unsupported verification type', 'invalid_request');
    const session = await tx(async (c) => {
      const uid = await consumeOneTimeToken(c, String(q.token || ''), type);
      if (!uid) return null;
      const r = await c.query(
        'update auth.users set email_confirmed_at = coalesce(email_confirmed_at, now()), updated_at = now() where id = $1 returning *', [uid]);
      const u = r.rows[0] as DbUser | undefined;
      if (!u || isBanned(u)) return null;
      return createSession(c, u, type === 'invite' ? 'invite' : 'otp');
    });
    if (!session) return redirectError(reply, to, 'otp_expired', OTP_EXPIRED_DESC);
    return reply.redirect(withHash(to, implicitHash(session, type)), 303);
  });

  // ---------- Google OAuth ----------
  app.get('/auth/v1/authorize', async (req, reply) => {
    const q: any = req.query || {};
    const to = safeRedirect(req, q.redirect_to);
    const provider = String(q.provider || '').toLowerCase();
    if (provider !== 'google') throw new AuthError(400, 'validation_failed', 'Unsupported provider: provider is not enabled');
    if (!googleEnabled()) {
      return redirectError(reply, to, 'provider_disabled', 'Google login chưa được cấu hình', 'unsupported_provider');
    }
    const { url, nonce } = await buildAuthorizeUrl(to, q.scopes);
    const secure = config.siteUrl.startsWith('https:') ? '; Secure' : '';
    reply.header('Set-Cookie', `${STATE_COOKIE}=${nonce}; Path=/auth/v1/callback; HttpOnly; SameSite=Lax; Max-Age=600${secure}`);
    return reply.redirect(url, 302);
  });
  app.get('/auth/v1/callback', async (req, reply) => {
    const q: any = req.query || {};
    reply.header('Set-Cookie', `${STATE_COOKIE}=; Path=/auth/v1/callback; HttpOnly; SameSite=Lax; Max-Age=0`);
    const st = q.state ? await readState(String(q.state), parseCookies(req.headers.cookie)[STATE_COOKIE]) : null;
    const to = safeRedirect(req, st?.redirectTo);
    if (!st) return redirectError(reply, to, 'bad_oauth_state', 'OAuth state is invalid or expired', 'invalid_request');
    if (q.error) return redirectError(reply, to, 'provider_error', String(q.error_description || q.error), 'access_denied');
    if (!googleEnabled()) return redirectError(reply, to, 'provider_disabled', 'Google login chưa được cấu hình', 'unsupported_provider');
    if (!q.code) return redirectError(reply, to, 'bad_oauth_callback', 'OAuth callback missing code', 'invalid_request');
    try {
      const claims = await exchangeCode(String(q.code), st.nonceHash);
      const session = await signInWithGoogleClaims(claims);
      return reply.redirect(withHash(to, implicitHash(session)), 303);
    } catch (e) {
      if (e instanceof OAuthFail) return redirectError(reply, to, 'provider_error', e.message, 'server_error');
      req.log.error(e);
      return redirectError(reply, to, 'unexpected_failure', 'Unexpected failure', 'server_error');
    }
  });

  // Mọi đường dẫn khác dưới /auth/v1 → 404 JSON
  app.all('/auth/v1/*', async () => { throw new AuthError(404, 'not_found', 'Not Found'); });
  app.all('/auth/v1', async () => { throw new AuthError(404, 'not_found', 'Not Found'); });
}

