// Kiểm thử /auth/v1 bằng supabase-js 2.45.4 thật, chạy với Postgres + PostgREST dev.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import bcrypt from 'bcryptjs';
import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { makeClient, parseHash, startApp, startMockResend, uniqueEmail, waitFor } from './helpers.js';

let resend: Awaited<ReturnType<typeof startMockResend>>;
let ctx: Awaited<ReturnType<typeof startApp>>;
const createdUsers: string[] = [];
const createdOrders: string[] = [];
const SITE = 'http://localhost:6000';

beforeAll(async () => {
  resend = await startMockResend();
  ctx = await startApp({ RESEND_API_KEY: 're_test_key', RESEND_API_URL: resend.url, SITE_URL: SITE, GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' });
});
afterAll(async () => {
  if (createdOrders.length) await ctx.pool.query('delete from public.orders where id = any($1::uuid[])', [createdOrders]);
  if (createdUsers.length) await ctx.pool.query('delete from auth.users where id = any($1::uuid[])', [createdUsers]);
  await ctx.app.close();
  await ctx.pool.end();
  await resend.close();
});

async function signUpUser(tag: string, password = 'Matkhau123!') {
  const sb = await makeClient(ctx.base);
  const email = uniqueEmail(tag);
  const { data, error } = await sb.auth.signUp({ email, password, options: { data: { full_name: 'Học viên ' + tag, phone: '0912345678' } } });
  expect(error).toBeNull();
  createdUsers.push(data.user!.id);
  return { sb, email, password, user: data.user!, session: data.session! };
}
const linkOnTestServer = (link: string) => link.replace(SITE, ctx.base);

describe('signUp / signIn', () => {
  it('signUp trả session + user (autoconfirm) và profile được tạo', async () => {
    const { sb, email, user, session } = await signUpUser('signup');
    expect(session.access_token).toBeTruthy();
    expect(session.refresh_token).toBeTruthy();
    expect(session.token_type).toBe('bearer');
    expect(session.expires_at).toBeGreaterThan(Date.now() / 1000);
    expect(user.email).toBe(email);
    expect(user.user_metadata.full_name).toBe('Học viên signup');
    expect(user.email_confirmed_at).toBeTruthy();
    expect(user.identities?.length).toBe(1);
    const { data: g } = await sb.auth.getUser();
    expect(g.user?.id).toBe(user.id);
    const { data: s } = await sb.auth.getSession();
    expect(s.session?.user.id).toBe(user.id);
    const prof = await ctx.pool.query('select * from public.profiles where id = $1', [user.id]);
    expect(prof.rows[0].full_name).toBe('Học viên signup');
    expect(prof.rows[0].phone).toBe('0912345678');
  });

  it('signUp email đã tồn tại → lỗi "User already registered"', async () => {
    const { email } = await signUpUser('dup');
    const sb = await makeClient(ctx.base);
    const { data, error } = await sb.auth.signUp({ email: email.toUpperCase(), password: 'khac123456' });
    expect(error?.message).toMatch(/already registered/);
    expect(error?.status).toBe(422);
    expect((error as any).code).toBe('user_already_exists');
    expect(data.session).toBeNull();
  });

  it('signUp mật khẩu yếu → weak_password', async () => {
    const sb = await makeClient(ctx.base);
    const { error } = await sb.auth.signUp({ email: uniqueEmail('weak'), password: '123' });
    expect(error?.name).toBe('AuthWeakPasswordError');
    expect((error as any).code).toBe('weak_password');
  });

  it('signInWithPassword đúng / sai', async () => {
    const { email, password, user } = await signUpUser('login');
    const sb = await makeClient(ctx.base);
    const bad = await sb.auth.signInWithPassword({ email, password: 'sai-mat-khau' });
    expect(bad.error?.name).toBe('AuthApiError');
    expect(bad.error?.message).toBe('Invalid login credentials');
    expect(bad.error?.status).toBe(400);
    expect((bad.error as any).code).toBe('invalid_credentials');
    const none = await sb.auth.signInWithPassword({ email: uniqueEmail('nobody'), password });
    expect(none.error?.message).toBe('Invalid login credentials');

    const ok = await sb.auth.signInWithPassword({ email: email.toUpperCase(), password });
    expect(ok.error).toBeNull();
    expect(ok.data.user?.id).toBe(user.id);
    expect(ok.data.user?.last_sign_in_at).toBeTruthy();
    // JWT có các claim như GoTrue
    const payload = JSON.parse(Buffer.from(ok.data.session!.access_token.split('.')[1], 'base64url').toString());
    expect(payload).toMatchObject({ sub: user.id, role: 'authenticated', aud: 'authenticated', email });
    expect(payload.session_id).toBeTruthy();
    expect(payload.user_metadata.full_name).toBe('Học viên login');
    expect(payload.app_metadata.provider).toBe('email');
  });

  it('user bị ban không đăng nhập được', async () => {
    const { email, password, user } = await signUpUser('ban');
    await ctx.pool.query(`update auth.users set banned_until = now() + interval '1 day' where id = $1`, [user.id]);
    const sb = await makeClient(ctx.base);
    const r = await sb.auth.signInWithPassword({ email, password });
    expect(r.error?.message).toBe('User is banned');
  });

  it('user nhập từ Supabase (bcrypt $2a$10$) đăng nhập được', async () => {
    const email = uniqueEmail('import');
    const id = randomUUID();
    const hash = bcrypt.hashSync('MatKhauCu!2024', 10);
    expect(hash.startsWith('$2a$10$')).toBe(true);
    await ctx.pool.query(
      `insert into auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data)
       values ($1, $2, $3, now() - interval '30 days', '{"full_name":"Cũ"}')`, [id, email, hash]);
    createdUsers.push(id);
    const sb = await makeClient(ctx.base);
    const r = await sb.auth.signInWithPassword({ email, password: 'MatKhauCu!2024' });
    expect(r.error).toBeNull();
    expect(r.data.user?.id).toBe(id);
    expect(r.data.user?.user_metadata.full_name).toBe('Cũ');
    // hash $2b$ (Go bcrypt mới) cũng được
    await ctx.pool.query('update auth.users set encrypted_password = $2 where id = $1', [id, hash.replace('$2a$', '$2b$')]);
    expect((await sb.auth.signInWithPassword({ email, password: 'MatKhauCu!2024' })).error).toBeNull();
  });
});

describe('updateUser / refresh / signOut', () => {
  it('updateUser data + password rồi đăng nhập bằng mật khẩu mới', async () => {
    const { sb, email, password } = await signUpUser('upd');
    const m = await sb.auth.updateUser({ data: { full_name: 'Tên mới', address: 'HN' } });
    expect(m.error).toBeNull();
    expect(m.data.user?.user_metadata).toMatchObject({ full_name: 'Tên mới', address: 'HN', phone: '0912345678' });
    const same = await sb.auth.updateUser({ password });
    expect((same.error as any)?.code).toBe('same_password');
    const p = await sb.auth.updateUser({ password: 'MatKhauMoi456' });
    expect(p.error).toBeNull();
    const sb2 = await makeClient(ctx.base);
    expect((await sb2.auth.signInWithPassword({ email, password })).error?.message).toBe('Invalid login credentials');
    expect((await sb2.auth.signInWithPassword({ email, password: 'MatKhauMoi456' })).error).toBeNull();
  });

  it('PUT /user không có / sai token → 401/403', async () => {
    const r1 = await fetch(`${ctx.base}/auth/v1/user`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'abcdefgh' }) });
    expect(r1.status).toBe(401);
    const forged = await new SignJWT({ role: 'authenticated', sub: randomUUID() }).setProtectedHeader({ alg: 'HS256' })
      .setExpirationTime('1h').sign(new TextEncoder().encode('x'.repeat(40)));
    const r2 = await fetch(`${ctx.base}/auth/v1/user`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${forged}` }, body: JSON.stringify({ password: 'abcdefgh' }) });
    expect(r2.status).toBe(403);
  });

  it('refreshSession xoay vòng token; dùng lại token cũ → thu hồi cả phiên', async () => {
    const { sb, session } = await signUpUser('refresh');
    const old = session.refresh_token;
    const r = await sb.auth.refreshSession();
    expect(r.error).toBeNull();
    expect(r.data.session?.refresh_token).not.toBe(old);
    const newer = r.data.session!.refresh_token;
    const rows = await ctx.pool.query('select token_hash from auth.refresh_tokens where user_id = $1', [session.user.id]);
    expect(rows.rows.every((x: any) => /^[0-9a-f]{64}$/.test(x.token_hash))).toBe(true);
    expect(rows.rows.some((x: any) => x.token_hash === old || x.token_hash === newer)).toBe(false);

    // dùng lại token cũ ngay (trong 10s) vẫn được (nhiều tab)
    const again = await fetch(`${ctx.base}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: old }) });
    expect(again.status).toBe(200);
    // giả lập đã quá 10s → dùng lại = tấn công → thu hồi cả họ
    await ctx.pool.query(`update auth.refresh_tokens set created_at = now() - interval '1 minute' where user_id = $1`, [session.user.id]);
    const reuse = await fetch(`${ctx.base}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: old }) });
    expect(reuse.status).toBe(400);
    expect((await reuse.json()).code).toBe('refresh_token_already_used');
    const sb3 = await makeClient(ctx.base);
    const r3 = await sb3.auth.refreshSession({ refresh_token: newer });
    expect(r3.error?.message).toMatch(/Invalid Refresh Token/);
  });

  it('signOut thu hồi refresh token và phiên', async () => {
    const { sb, session } = await signUpUser('logout');
    const { error } = await sb.auth.signOut();
    expect(error).toBeNull();
    const sb2 = await makeClient(ctx.base);
    const r = await sb2.auth.refreshSession({ refresh_token: session.refresh_token });
    expect(r.error?.message).toMatch(/Invalid Refresh Token/);
    // access token cũ không dùng được cho /user (session_not_found)
    const u = await fetch(`${ctx.base}/auth/v1/user`, { headers: { Authorization: `Bearer ${session.access_token}` } });
    expect(u.status).toBe(403);
    expect((await u.json()).code).toBe('session_not_found');
  });

  it('signOut scope local chỉ thu hồi phiên hiện tại', async () => {
    const { email, password } = await signUpUser('local');
    const a = await makeClient(ctx.base);
    const b = await makeClient(ctx.base);
    await a.auth.signInWithPassword({ email, password });
    const sb = (await b.auth.signInWithPassword({ email, password })).data.session!;
    await a.auth.signOut({ scope: 'local' });
    const r = await (await makeClient(ctx.base)).auth.refreshSession({ refresh_token: sb.refresh_token });
    expect(r.error).toBeNull();
  });
});

describe('quên mật khẩu', () => {
  async function requestReset(email: string, redirectTo: string) {
    const before = resend.mails.length;
    const sb = await makeClient(ctx.base);
    const { data, error } = await sb.auth.resetPasswordForEmail(email, { redirectTo });
    expect(error).toBeNull();
    expect(data).toEqual({});
    const mail = await waitFor(() => resend.mails.slice(before).find((m) => m.to === email));
    const link = /href="([^"]+)"/.exec(mail.html)![1].replace(/&amp;/g, '&');
    return { mail, link };
  }

  it('recover gửi mail có link verify; link → hash access_token; dùng được updateUser', async () => {
    const { email } = await signUpUser('recover');
    const { mail, link } = await requestReset(email, ctx.base + '/');
    expect(mail.subject).toBe('Đặt lại mật khẩu ZiZi Chinese');
    expect(link.startsWith(`${SITE}/auth/v1/verify?token=`)).toBe(true);
    expect(link).toContain('type=recovery');

    const r = await fetch(linkOnTestServer(link), { redirect: 'manual' });
    expect(r.status).toBe(303);
    const loc = r.headers.get('location')!;
    expect(loc.startsWith(ctx.base + '/#')).toBe(true);
    const h = parseHash(loc);
    expect(h.get('type')).toBe('recovery');
    expect(h.get('token_type')).toBe('bearer');
    expect(Number(h.get('expires_in'))).toBeGreaterThan(0);
    expect(Number(h.get('expires_at'))).toBeGreaterThan(Date.now() / 1000);

    // như front-end: setSession từ hash rồi updateUser({password})
    const sb = await makeClient(ctx.base);
    const s = await sb.auth.setSession({ access_token: h.get('access_token')!, refresh_token: h.get('refresh_token')! });
    expect(s.error).toBeNull();
    expect(s.data.session?.user.email).toBe(email);
    const u = await sb.auth.updateUser({ password: 'SauKhiReset789' });
    expect(u.error).toBeNull();
    const login = await (await makeClient(ctx.base)).auth.signInWithPassword({ email, password: 'SauKhiReset789' });
    expect(login.error).toBeNull();

    // link đã dùng → otp_expired
    const r2 = await fetch(linkOnTestServer(link), { redirect: 'manual' });
    const h2 = parseHash(r2.headers.get('location')!);
    expect(h2.get('error')).toBe('access_denied');
    expect(h2.get('error_code')).toBe('otp_expired');
    expect(h2.get('error_description')).toBeTruthy();
    expect(h2.get('access_token')).toBeNull();
  });

  it('email không tồn tại → vẫn 200 {} và không gửi mail', async () => {
    const before = resend.mails.length;
    const email = uniqueEmail('ghost');
    const r = await fetch(`${ctx.base}/auth/v1/recover`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({});
    await new Promise((res) => setTimeout(res, 300));
    expect(resend.mails.slice(before).some((m) => m.to === email)).toBe(false);
  });

  it('token hết hạn → otp_expired', async () => {
    const { email, user } = await signUpUser('expired');
    const { generateRecoveryLink } = await import('../../src/auth/admin.js');
    const link = (await generateRecoveryLink(email, ctx.base + '/'))!;
    await ctx.pool.query(`update auth.one_time_tokens set expires_at = now() - interval '1 minute' where user_id = $1`, [user.id]);
    const r = await fetch(linkOnTestServer(link), { redirect: 'manual' });
    expect(r.status).toBe(303);
    const loc = r.headers.get('location')!;
    expect(loc.startsWith(ctx.base + '/#')).toBe(true);
    expect(parseHash(loc).get('error_code')).toBe('otp_expired');
  });

  it('chặn open redirect', async () => {
    const { email } = await signUpUser('redir');
    // redirect_to lạ trong /recover → link trong mail trỏ về SITE_URL
    const { link } = await requestReset(email, 'https://evil.example/steal');
    expect(new URL(link).searchParams.get('redirect_to')).toBe(SITE);
    // sửa tay redirect_to trong link → vẫn về SITE_URL
    const tampered = new URL(linkOnTestServer(link));
    tampered.searchParams.set('redirect_to', 'https://evil.example/steal');
    const r = await fetch(tampered, { redirect: 'manual' });
    const loc = r.headers.get('location')!;
    expect(loc.startsWith(SITE + '#') || loc.startsWith(SITE + '/#')).toBe(true);
    expect(parseHash(loc).get('access_token')).toBeTruthy();
    // token sai + redirect lạ
    for (const evil of ['https://evil.example/', '//evil.example/', 'javascript:alert(1)', 'http://localhost:6000.evil.example/']) {
      const r2 = await fetch(`${ctx.base}/auth/v1/verify?token=nope&type=recovery&redirect_to=${encodeURIComponent(evil)}`, { redirect: 'manual' });
      const l2 = r2.headers.get('location')!;
      expect(l2.startsWith(SITE + '/#') || l2.startsWith(SITE + '#')).toBe(true);
      expect(parseHash(l2).get('error_code')).toBe('otp_expired');
    }
  });
});

describe('admin.ts', () => {
  it('adminCreateUser / findUserByEmail / inviteUser', async () => {
    const admin = await import('../../src/auth/admin.js');
    const email = uniqueEmail('admin');
    const c = await admin.adminCreateUser({ email: email.toUpperCase(), password: 'Pass123456', emailConfirm: true, userMetadata: { full_name: 'A' } });
    expect('user' in c).toBe(true);
    const u = (c as any).user;
    createdUsers.push(u.id);
    expect(u.email).toBe(email);
    expect(await admin.adminCreateUser({ email, password: 'x123456' })).toEqual({ error: 'email_exists' });
    expect((await admin.findUserByEmail(email.toUpperCase()))?.id).toBe(u.id);
    expect(await admin.findUserByEmail(uniqueEmail('none'))).toBeNull();
    expect(await admin.generateRecoveryLink(uniqueEmail('none'), SITE)).toBeNull();
    const sb = await makeClient(ctx.base);
    expect((await sb.auth.signInWithPassword({ email, password: 'Pass123456' })).error).toBeNull();

    const inv = await admin.inviteUser(uniqueEmail('invite'), ctx.base + '/quantri');
    expect('link' in inv).toBe(true);
    const { user: iu, link } = inv as any;
    createdUsers.push(iu.id);
    expect(link).toContain('type=invite');
    expect(await admin.inviteUser(iu.email, SITE)).toEqual({ error: 'email_exists' });
    const r = await fetch(linkOnTestServer(link), { redirect: 'manual' });
    const loc = r.headers.get('location')!;
    expect(loc.startsWith(ctx.base + '/quantri#')).toBe(true);
    const h = parseHash(loc);
    expect(h.get('type')).toBe('invite');
    const sb2 = await makeClient(ctx.base);
    await sb2.auth.setSession({ access_token: h.get('access_token')!, refresh_token: h.get('refresh_token')! });
    expect((await sb2.auth.updateUser({ password: 'NhanVien123' })).error).toBeNull();
    expect((await (await makeClient(ctx.base)).auth.signInWithPassword({ email: iu.email, password: 'NhanVien123' })).error).toBeNull();
  });
});

describe('RLS qua /rest/v1 với JWT của auth', () => {
  it('profiles/orders chỉ thấy của mình; không tự nâng role admin; JWT giả bị bỏ qua', async () => {
    const A = await signUpUser('rlsA');
    const B = await signUpUser('rlsB');
    for (const [u, code] of [[A.user, 'ZZA'], [B.user, 'ZZB']] as const) {
      const r = await ctx.pool.query(
        `insert into public.orders (code, user_id, customer_email, amount) values ($1, $2, $3, 1000) returning id`,
        [`${code}-${randomUUID().slice(0, 8)}`, u.id, u.email]);
      createdOrders.push(r.rows[0].id);
    }
    const profs = await A.sb.from('profiles').select('*');
    expect(profs.error).toBeNull();
    expect(profs.data!.map((p: any) => p.id)).toEqual([A.user.id]);
    const orders = await A.sb.from('orders').select('*');
    expect(orders.error).toBeNull();
    expect(orders.data!.length).toBe(1);
    expect(orders.data![0].user_id).toBe(A.user.id);

    const up = await A.sb.from('profiles').update({ role: 'admin', full_name: 'Đổi tên' }).eq('id', A.user.id).select();
    expect(up.error).toBeNull();
    const row = (await ctx.pool.query('select role, full_name from public.profiles where id = $1', [A.user.id])).rows[0];
    expect(row.role).toBe('student');
    expect(row.full_name).toBe('Đổi tên');

    // JWT ký bằng khoá khác, giả làm B → bị coi là anon
    const forged = await new SignJWT({ role: 'authenticated', aud: 'authenticated', email: B.email })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setSubject(B.user.id).setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode('another-secret-another-secret-another-secret'));
    const fr = await fetch(`${ctx.base}/rest/v1/profiles?select=id`, { headers: { Authorization: `Bearer ${forged}`, apikey: 'any' } });
    expect(fr.status).toBe(200);
    expect(await fr.json()).toEqual([]);
    const real = await fetch(`${ctx.base}/rest/v1/profiles?select=id`, { headers: { Authorization: `Bearer ${B.session.access_token}` } });
    expect((await real.json()).map((p: any) => p.id)).toEqual([B.user.id]);
  });
});

describe('khác', () => {
  it('settings, Google chưa cấu hình, 404', async () => {
    const s = await (await fetch(`${ctx.base}/auth/v1/settings`)).json();
    expect(s.external.google).toBe(false);
    expect(s.mailer_autoconfirm).toBe(true);
    const sb = await makeClient(ctx.base);
    const { data } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: ctx.base + '/', skipBrowserRedirect: true } });
    const r = await fetch(data.url!, { redirect: 'manual' });
    const loc = r.headers.get('location')!;
    expect(loc.startsWith(ctx.base + '/#')).toBe(true);
    expect(parseHash(loc).get('error_description')).toBe('Google login chưa được cấu hình');
    const nf = await fetch(`${ctx.base}/auth/v1/khong-co`);
    expect(nf.status).toBe(404);
    expect(nf.headers.get('content-type')).toMatch(/json/);
    const nf2 = await fetch(`${ctx.base}/auth/v1/otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(nf2.status).toBe(404);
  });
});
