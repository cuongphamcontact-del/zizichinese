// Đăng nhập Google (OIDC authorization code). state ký HS256 + cookie nonce gắn với trình duyệt.
import { SignJWT, jwtVerify, decodeJwt } from 'jose';
import { createHash } from 'node:crypto';
import { config } from '../config.js';
import { createSession, getUserByEmail, insertUser, isBanned, tx, getUserById, type SessionPayload } from './service.js';
import { randomToken, sha256 } from './util.js';

// Có thể thay trong test (fetch giả, endpoint giả)
export const googleDeps = {
  fetch: ((...a: Parameters<typeof fetch>) => fetch(...a)) as typeof fetch,
  authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  issuers: ['https://accounts.google.com', 'accounts.google.com'],
};

export const STATE_COOKIE = 'zz_oauth_nonce';
export const googleEnabled = () => !!(config.googleClientId && config.googleClientSecret);
export const callbackUrl = () => `${config.siteUrl}/auth/v1/callback`;

const stateKey = () => createHash('sha256').update('oauth_state:' + config.jwtSecret).digest();

/** Tạo URL chuyển sang Google + giá trị cookie nonce. */
export async function buildAuthorizeUrl(redirectTo: string, scopes?: string) {
  const nonce = randomToken(24);
  const state = await new SignJWT({ rt: redirectTo, nh: sha256(nonce) })
    .setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime('10m').sign(stateKey());
  const p = new URLSearchParams({
    client_id: config.googleClientId,
    redirect_uri: callbackUrl(),
    response_type: 'code',
    scope: ['openid', 'email', 'profile', ...(scopes ? scopes.split(/[\s,]+/).filter(Boolean) : [])].filter((v, i, a) => a.indexOf(v) === i).join(' '),
    state,
    nonce: sha256(nonce),
    access_type: 'online',
    prompt: 'select_account',
  });
  return { url: `${googleDeps.authUrl}?${p}`, nonce };
}

/** Kiểm state + cookie. Trả redirect_to đã lưu, hoặc null nếu sai. */
export async function readState(state: string, cookieNonce: string | undefined): Promise<{ redirectTo: string; nonceHash: string } | null> {
  try {
    const { payload } = await jwtVerify(state, stateKey(), { algorithms: ['HS256'] });
    if (!cookieNonce || sha256(cookieNonce) !== payload.nh) return null;
    return { redirectTo: String(payload.rt), nonceHash: String(payload.nh) };
  } catch { return null; }
}

export class OAuthFail extends Error {}

/** Đổi code lấy id_token, kiểm aud/iss/exp/nonce/email_verified. */
export async function exchangeCode(code: string, nonceHash: string) {
  const r = await googleDeps.fetch(googleDeps.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      code, client_id: config.googleClientId, client_secret: config.googleClientSecret,
      redirect_uri: callbackUrl(), grant_type: 'authorization_code',
    }).toString(),
  });
  if (!r.ok) throw new OAuthFail('Unable to exchange external code');
  const body: any = await r.json().catch(() => ({}));
  if (!body.id_token) throw new OAuthFail('Missing id_token');
  // id_token nhận trực tiếp từ Google qua TLS → OIDC cho phép không kiểm chữ ký (Core 3.1.3.7), vẫn kiểm claim
  let c: any;
  try { c = decodeJwt(body.id_token); } catch { throw new OAuthFail('Invalid id_token'); }
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(config.googleClientId)) throw new OAuthFail('Invalid id_token audience');
  if (!googleDeps.issuers.includes(c.iss)) throw new OAuthFail('Invalid id_token issuer');
  if (!c.exp || c.exp * 1000 < Date.now()) throw new OAuthFail('Expired id_token');
  if (c.nonce !== nonceHash) throw new OAuthFail('Invalid nonce');
  if (!c.sub || !c.email) throw new OAuthFail('Missing email');
  if (c.email_verified !== true && c.email_verified !== 'true') throw new OAuthFail('Unverified email');
  return c as { sub: string; email: string; name?: string; picture?: string; [k: string]: unknown };
}

/** Tìm hoặc tạo user theo identity Google / email đã xác minh, liên kết auth.identities, tạo phiên. */
export async function signInWithGoogleClaims(c: { sub: string; email: string; name?: string; picture?: string; [k: string]: unknown }): Promise<SessionPayload> {
  const email = c.email.trim().toLowerCase();
  const idData = {
    iss: c.iss, sub: c.sub, email, email_verified: true, phone_verified: false,
    name: c.name, full_name: c.name, avatar_url: c.picture, picture: c.picture, provider_id: c.sub,
  };
  return tx(async (db) => {
    const found = await db.query(`select user_id from auth.identities where provider = 'google' and provider_id = $1`, [c.sub]);
    let user = found.rows[0] ? await getUserById(found.rows[0].user_id, db) : null;
    if (!user) user = await getUserByEmail(email, db);
    if (!user) {
      user = await insertUser(db, {
        email, passwordHash: null, confirmed: true,
        userMeta: Object.fromEntries(Object.entries(idData).filter(([, v]) => v !== undefined)),
        appMeta: { provider: 'google', providers: ['google'] },
        identity: { provider: 'google', providerId: c.sub, data: idData },
      });
    } else {
      await db.query(
        `insert into auth.identities (user_id, provider, provider_id, identity_data) values ($1, 'google', $2, $3)
         on conflict (provider, provider_id) do update set identity_data = excluded.identity_data`,
        [user.id, c.sub, JSON.stringify(idData)]);
      const r = await db.query(
        `update auth.users set
           email_confirmed_at = coalesce(email_confirmed_at, now()),
           raw_app_meta_data = jsonb_set(coalesce(raw_app_meta_data, '{}'::jsonb), '{providers}',
             (select coalesce(jsonb_agg(distinct p), '[]'::jsonb) from jsonb_array_elements_text(
                coalesce(raw_app_meta_data->'providers', '[]'::jsonb) || '["google"]'::jsonb) p)),
           updated_at = now()
         where id = $1 returning *`, [user.id]);
      user = r.rows[0];
    }
    if (isBanned(user!)) throw new OAuthFail('User is banned');
    return createSession(db, user!, 'oauth');
  });
}
