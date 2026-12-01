// Google OAuth với token endpoint giả (fetch injection).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { makeClient, parseHash, startApp, uniqueEmail } from './helpers.js';

let ctx: Awaited<ReturnType<typeof startApp>>;
let google: typeof import('../../src/auth/google.js');
const createdUsers: string[] = [];
const CLIENT_ID = 'test-client.apps.googleusercontent.com';
let nextClaims: Record<string, unknown> = {};
let lastTokenBody = '';

beforeAll(async () => {
  ctx = await startApp({ GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: 'test-secret', SITE_URL: 'http://localhost:6000' });
  google = await import('../../src/auth/google.js');
  google.googleDeps.fetch = (async (_url: any, init: any) => {
    lastTokenBody = String(init?.body || '');
    const idToken = await new SignJWT({ aud: CLIENT_ID, iss: 'https://accounts.google.com', email_verified: true, ...nextClaims })
      .setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime('5m').sign(new TextEncoder().encode('google-test-key-google-test-key!!'));
    return new Response(JSON.stringify({ access_token: 'ya29.x', id_token: idToken, token_type: 'Bearer' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as any;
});
afterAll(async () => {
  if (createdUsers.length) await ctx.pool.query('delete from auth.users where id = any($1::uuid[])', [createdUsers]);
  await ctx.app.close();
  await ctx.pool.end();
});

async function authorize(redirectTo: string) {
  const r = await fetch(`${ctx.base}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(redirectTo)}`, { redirect: 'manual' });
  expect(r.status).toBe(302);
  const loc = new URL(r.headers.get('location')!);
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  return { loc, cookie, state: loc.searchParams.get('state')!, nonce: loc.searchParams.get('nonce')! };
}

describe('Google OAuth', () => {
  it('authorize → callback tạo user mới, liên kết identity, trả hash phiên', async () => {
    const { loc, cookie, state, nonce } = await authorize(ctx.base + '/');
    expect(loc.origin + loc.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(loc.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(loc.searchParams.get('redirect_uri')).toBe('http://localhost:6000/auth/v1/callback');
    expect(loc.searchParams.get('scope')).toContain('email');
    const email = uniqueEmail('g');
    const sub = 'g-' + randomUUID();
    nextClaims = { sub, email, name: 'Google User', picture: 'https://x/p.png', nonce };
    const cb = await fetch(`${ctx.base}/auth/v1/callback?code=abc&state=${encodeURIComponent(state)}`, { redirect: 'manual', headers: { Cookie: cookie } });
    expect(cb.status).toBe(303);
    expect(lastTokenBody).toContain('code=abc');
    expect(lastTokenBody).toContain('client_secret=test-secret');
    const to = cb.headers.get('location')!;
    expect(to.startsWith(ctx.base + '/#')).toBe(true);
    const h = parseHash(to);
    expect(h.get('access_token')).toBeTruthy();
    const sb = await makeClient(ctx.base);
    const s = await sb.auth.setSession({ access_token: h.get('access_token')!, refresh_token: h.get('refresh_token')! });
    expect(s.error).toBeNull();
    const u = s.data.user!;
    createdUsers.push(u.id);
    expect(u.email).toBe(email);
    expect(u.app_metadata.provider).toBe('google');
    expect(u.identities?.[0].provider).toBe('google');
    expect(u.user_metadata.full_name).toBe('Google User');

    // đăng nhập lần 2 với cùng sub → cùng user
    const a2 = await authorize(ctx.base + '/');
    nextClaims = { sub, email, nonce: a2.nonce };
    const cb2 = await fetch(`${ctx.base}/auth/v1/callback?code=def&state=${encodeURIComponent(a2.state)}`, { redirect: 'manual', headers: { Cookie: a2.cookie } });
    const h2 = parseHash(cb2.headers.get('location')!);
    const p = JSON.parse(Buffer.from(h2.get('access_token')!.split('.')[1], 'base64url').toString());
    expect(p.sub).toBe(u.id);
  });

  it('liên kết vào user email có sẵn', async () => {
    const sb = await makeClient(ctx.base);
    const email = uniqueEmail('glink');
    const su = await sb.auth.signUp({ email, password: 'Matkhau123' });
    createdUsers.push(su.data.user!.id);
    const a = await authorize(ctx.base + '/');
    nextClaims = { sub: 'g-' + randomUUID(), email: email.toUpperCase(), nonce: a.nonce };
    const cb = await fetch(`${ctx.base}/auth/v1/callback?code=x&state=${encodeURIComponent(a.state)}`, { redirect: 'manual', headers: { Cookie: a.cookie } });
    const h = parseHash(cb.headers.get('location')!);
    const p = JSON.parse(Buffer.from(h.get('access_token')!.split('.')[1], 'base64url').toString());
    expect(p.sub).toBe(su.data.user!.id);
    const ids = await ctx.pool.query('select provider from auth.identities where user_id = $1 order by provider', [su.data.user!.id]);
    expect(ids.rows.map((r: any) => r.provider)).toEqual(['email', 'google']);
    const app = await ctx.pool.query('select raw_app_meta_data from auth.users where id = $1', [su.data.user!.id]);
    expect(app.rows[0].raw_app_meta_data.providers.sort()).toEqual(['email', 'google']);
  });

  it('thiếu cookie / sai nonce / email chưa xác minh / redirect lạ → lỗi', async () => {
    const a = await authorize(ctx.base + '/');
    const noCookie = await fetch(`${ctx.base}/auth/v1/callback?code=x&state=${encodeURIComponent(a.state)}`, { redirect: 'manual' });
    expect(parseHash(noCookie.headers.get('location')!).get('error_code')).toBe('bad_oauth_state');

    nextClaims = { sub: 'g-' + randomUUID(), email: uniqueEmail('gn'), nonce: 'wrong' };
    const badNonce = await fetch(`${ctx.base}/auth/v1/callback?code=x&state=${encodeURIComponent(a.state)}`, { redirect: 'manual', headers: { Cookie: a.cookie } });
    const hb = parseHash(badNonce.headers.get('location')!);
    expect(hb.get('error')).toBe('server_error');
    expect(hb.get('access_token')).toBeNull();

    nextClaims = { sub: 'g-' + randomUUID(), email: uniqueEmail('gu'), nonce: a.nonce, email_verified: false };
    const unv = await fetch(`${ctx.base}/auth/v1/callback?code=x&state=${encodeURIComponent(a.state)}`, { redirect: 'manual', headers: { Cookie: a.cookie } });
    expect(parseHash(unv.headers.get('location')!).get('error_description')).toBe('Unverified email');

    const evil = await authorize('https://evil.example/');
    nextClaims = { sub: 'g-' + randomUUID(), email: uniqueEmail('ge'), nonce: evil.nonce };
    const ev = await fetch(`${ctx.base}/auth/v1/callback?code=x&state=${encodeURIComponent(evil.state)}`, { redirect: 'manual', headers: { Cookie: evil.cookie } });
    const loc = ev.headers.get('location')!;
    expect(loc.startsWith('http://localhost:6000')).toBe(true);
    const p = JSON.parse(Buffer.from(parseHash(loc).get('access_token')!.split('.')[1], 'base64url').toString());
    createdUsers.push(p.sub);

    const deny = await fetch(`${ctx.base}/auth/v1/callback?error=access_denied&state=${encodeURIComponent(a.state)}`, { redirect: 'manual', headers: { Cookie: a.cookie } });
    expect(parseHash(deny.headers.get('location')!).get('error')).toBe('access_denied');

    const s = await (await fetch(`${ctx.base}/auth/v1/settings`)).json();
    expect(s.external.google).toBe(true);
  });
});
