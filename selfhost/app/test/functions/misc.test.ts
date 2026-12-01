import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { rnd, setTestEnv, startMockServer, testEmail } from './helpers.js';

vi.mock('../../src/auth/admin.js', async (importOriginal) => {
  const { wrapAdmin } = await import('./admin-fallback.js');
  return wrapAdmin(await importOriginal());
});

const mock = await startMockServer();
setTestEnv(mock.base);
const { buildApp } = await import('../../src/app.js');
const { q, one, pool } = await import('../../src/lib/db.js');
const { signAccessToken } = await import('../../src/lib/jwt.js');
const { genOrderCode } = await import('../../src/functions/pricing.js');
const { adminCreateUser } = await import('../../src/auth/admin.js');
const { fallbackUsed } = await import('./admin-fallback.js');

const app = await buildApp();
const emails: string[] = [];
const codes: string[] = [];

async function newUser(tag: string, role?: 'admin' | 'student') {
  const email = testEmail(tag);
  emails.push(email);
  const r = await adminCreateUser({ email, password: 'Pw-' + rnd(6), emailConfirm: true, userMetadata: { full_name: tag } });
  if (!('user' in r)) throw new Error('create failed: ' + r.error);
  if (role === 'admin') {
    // trigger protect_profile_role chặn UPDATE role → tạo lại dòng profile (INSERT không bị chặn)
    await q(`delete from profiles where id = $1`, [r.user.id]);
    await q(`insert into profiles (id, email, role) values ($1, $2, 'admin')`, [r.user.id, email]);
  }
  const { token } = await signAccessToken({ id: r.user.id, email });
  return { id: r.user.id, email, token };
}
const call = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, payload: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });

beforeAll(async () => { await app.ready(); });
afterAll(async () => {
  try {
    await q(`delete from orders where code = any($1)`, [codes]);
    await q(`delete from auth.users where lower(email) = any($1)`, [emails.map((e) => e.toLowerCase())]);
  } finally {
    await app.close();
    await pool.end();
    await mock.close();
  }
  if (fallbackUsed.size) console.warn('[functions tests] auth/admin.ts chưa triển khai → dùng bản giả cho:', [...fallbackUsed].join(', '));
});

describe('order-status', () => {
  it('400 / 404 / ok', async () => {
    let r = await app.inject({ method: 'GET', url: '/functions/v1/order-status' });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: 'code_required' });
    expect(r.headers['access-control-allow-origin']).toBe('*');

    r = await app.inject({ method: 'GET', url: '/functions/v1/order-status?code=ZIZI000000' });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: 'not_found' });

    const code = genOrderCode();
    codes.push(code);
    await q(`insert into orders (code, customer_email, amount, variant, status) values ($1, 'x@example.test', 1000, 'soft', 'paid')`, [code]);
    r = await app.inject({ method: 'GET', url: `/functions/v1/order-status?code=%20${code.toLowerCase()}%20` });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, status: 'paid', variant: 'soft' });

    r = await app.inject({ method: 'OPTIONS', url: '/functions/v1/order-status' });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe('ok');
  });
});

describe('forgot-password', () => {
  it('email sai → 400', async () => {
    const r = await call('/functions/v1/forgot-password', { email: 'abc' });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: 'email_invalid', message: 'Email không hợp lệ.' });
  });
  it('email có tài khoản → ok + mail có link', async () => {
    const u = await newUser('fp');
    const r = await call('/functions/v1/forgot-password', { email: '  ' + u.email.toUpperCase() + ' ' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
    expect(r.headers['access-control-allow-methods']).toBe('POST, OPTIONS');
    const m = mock.emailsTo(u.email);
    expect(m).toHaveLength(1);
    expect(m[0].body.subject).toBe('Đặt lại mật khẩu ZiZi Chinese');
    expect(m[0].body.html).toMatch(/href="https:\/\/zizi\.test[^"]*"/);
    expect(m[0].body.html).toContain('Đặt mật khẩu mới →');
  });
  it('email không tồn tại → vẫn ok, không gửi mail', async () => {
    const email = testEmail('nobody');
    const before = mock.emails.length;
    const r = await call('/functions/v1/forgot-password', { email });
    expect(r.json()).toEqual({ ok: true });
    expect(mock.emails.length).toBe(before);
  });
});

describe('staff-invite', () => {
  it('không có Authorization → 401; token rác → 401', async () => {
    let r = await call('/functions/v1/staff-invite', { email: testEmail('s') });
    expect(r.statusCode).toBe(401);
    expect(r.json()).toEqual({ error: 'unauthorized' });
    r = await call('/functions/v1/staff-invite', { email: testEmail('s') }, { authorization: 'Bearer abc.def.ghi' });
    expect(r.statusCode).toBe(401);
  });
  it('không phải admin → 403', async () => {
    const s = await newUser('student');
    const r = await call('/functions/v1/staff-invite', { email: testEmail('s') }, { authorization: `Bearer ${s.token}` });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toEqual({ error: 'forbidden', message: 'Chỉ chủ tài khoản mới được phân quyền.' });
  });
  it('admin mời nhân viên MỚI: tạo user, role staff + perms, mail đặt mật khẩu + mail thông báo', async () => {
    const admin = await newUser('admin', 'admin');
    const email = testEmail('staff');
    emails.push(email);
    const r = await call('/functions/v1/staff-invite', {
      email: email.toUpperCase(), name: 'Nhân Viên A', full: false, perms: ['orders', 'students'], permsText: ['Đơn hàng', 'Học viên'],
    }, { authorization: `Bearer ${admin.token}` });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, created: true, role: 'staff', mailSent: true, mailError: '' });
    const p = await one(`select role, perms, full_name, email from profiles where lower(email) = $1`, [email]);
    expect(p).toEqual({ role: 'staff', perms: ['orders', 'students'], full_name: 'Nhân Viên A', email });
    const m = mock.emailsTo(email);
    expect(m.map((x) => x.body.subject)).toEqual(['Đặt mật khẩu ZiZi Chinese', 'Bạn được cấp quyền quản trị ZiZi Chinese']);
    expect(m[0].body.html).toMatch(/href="https:\/\/zizi\.test[^"]*"/);
    expect(m[1].body.html).toContain('href="https://zizi.test/quantri"');
    expect(m[1].body.html).toContain('<li style="margin:3px 0">Đơn hàng</li>');
    expect(m[1].body.html).toContain('<b>Nhân viên hỗ trợ</b>');
  });
  it('admin nâng user CÓ SẴN lên toàn quyền: created=false, perms=[], chỉ 1 mail', async () => {
    const admin = await newUser('admin2', 'admin');
    const u = await newUser('exist');
    const r = await call('/functions/v1/staff-invite', { email: u.email, name: 'Chủ 2', full: true, perms: ['x'] }, { authorization: `Bearer ${admin.token}` });
    expect(r.json()).toEqual({ ok: true, created: false, role: 'admin', mailSent: true, mailError: '' });
    expect(await one(`select role, perms from profiles where id = $1`, [u.id])).toEqual({ role: 'admin', perms: [] });
    const m = mock.emailsTo(u.email);
    expect(m).toHaveLength(1);
    expect(m[0].body.html).toContain('Toàn quyền quản trị.');
    expect(m[0].body.html).toContain('<b>Quản trị viên (toàn quyền)</b>');
  });
  it('email sai → 400', async () => {
    const admin = await newUser('admin3', 'admin');
    const r = await call('/functions/v1/staff-invite', { email: 'xx' }, { authorization: `Bearer ${admin.token}` });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('email_invalid');
  });
});

describe('routing', () => {
  it('function lạ → 404', async () => {
    const r = await app.inject({ method: 'POST', url: '/functions/v1/khong-co' });
    expect(r.statusCode).toBe(404);
  });
});
