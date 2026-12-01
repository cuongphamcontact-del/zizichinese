import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import { randomInt } from 'node:crypto';
import { rnd, setTestEnv, startMockServer, testEmail } from './helpers.js';

vi.mock('../../src/auth/admin.js', async (importOriginal) => {
  const { wrapAdmin } = await import('./admin-fallback.js');
  return wrapAdmin(await importOriginal());
});

const mock = await startMockServer();
setTestEnv(mock.base);
const KEY = process.env.SEPAY_WEBHOOK_API_KEY!;
const { buildApp } = await import('../../src/app.js');
const { q, one, pool } = await import('../../src/lib/db.js');
const { config } = await import('../../src/config.js');
const { genOrderCode } = await import('../../src/functions/pricing.js');
const { adminCreateUser } = await import('../../src/auth/admin.js');
const { fallbackUsed } = await import('./admin-fallback.js');

const app = await buildApp();
const tag = rnd(4);
let courseId = '';
let docId = '';
const orderIds: string[] = [];
const emails: string[] = [];
const txnIds: string[] = [];

async function makeOrder(o: { email?: string; amount?: number; items?: any[]; name?: string } = {}) {
  const email = o.email || testEmail('wh');
  emails.push(email);
  const code = genOrderCode();
  const items = o.items ?? [{ product_id: courseId, name: `FNT Khoá ${tag}`, variant: 'course', price: 499000, type: 'video', schedule: '' }];
  const r = await one<{ id: string; code: string }>(
    `insert into orders (code, product_id, customer_name, customer_email, variant, amount, items, status, source,
       fbp, fbc, client_ua, client_ip, event_source_url)
     values ($1, $2, $3, $4, $5::order_variant, $6, $7::jsonb, 'pending', 'auto', 'fb.1.111.222', 'fb.1.111.abc', 'UA/1', '203.0.113.5', 'https://zizi.test/hsk1')
     returning id, code`,
    [code, items[0]?.product_id ?? courseId, o.name ?? 'Học Viên', email, items[0]?.variant ?? 'course', o.amount ?? 538920, JSON.stringify(items)]);
  orderIds.push(r!.id);
  return { ...r!, email };
}

// Payload SePay thật (https://docs.sepay.vn/tich-hop-webhooks.html)
function sepayPayload(code: string | null, amount: number, extra: Record<string, unknown> = {}) {
  const id = randomInt(10_000_000, 2_000_000_000);
  txnIds.push(String(id));
  return {
    id,
    gateway: 'MBBank',
    transactionDate: '2026-12-01 10:15:30',
    accountNumber: '0999888777',
    code,
    content: `MBVCB.8123456.${code ? code.toLowerCase() : 'chuyen tien'}.CT tu 0123456789 NGUYEN VAN A toi 0999888777`,
    transferType: 'in',
    transferAmount: amount,
    accumulated: 25_000_000,
    subAccount: null,
    referenceCode: 'FT' + randomInt(1e9, 9e9),
    description: 'BankAPINotify ' + (code || ''),
    ...extra,
  };
}

async function hook(payload: unknown, auth: string | null = `Apikey ${KEY}`, url = '/functions/v1/sepay-webhook') {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (auth !== null) headers.authorization = auth;
  const r = await app.inject({ method: 'POST', url, payload: JSON.stringify(payload), headers });
  return { status: r.statusCode, body: r.json() };
}
const logFor = (txn: number | string) =>
  one<{ note: string; matched_order: string | null }>(`select note, matched_order from webhook_logs where payload->>'id' = $1 order by created_at desc limit 1`, [String(txn)]);
const enrollmentsOf = (orderId: string) => q(`select e.product_id from enrollments e where e.order_id = $1`, [orderId]);

beforeAll(async () => {
  await app.ready();
  courseId = (await one<{ id: string }>(`insert into products (type, name, slug, price) values ('video', $1, $2, 499000) returning id`, [`FNT Khoá ${tag}`, `fnt-wh-course-${tag}`]))!.id;
  docId = (await one<{ id: string }>(`insert into products (type, name, slug, price, hard_price, ship_fee) values ('doc', $1, $2, 99000, 189000, 30000) returning id`, [`FNT Sách ${tag}`, `fnt-wh-doc-${tag}`]))!.id;
});

afterAll(async () => {
  try {
    await q(`delete from webhook_logs where payload->>'id' = any($1) or matched_order = any($2)`, [txnIds, orderIds]);
    await q(`delete from orders where id = any($1)`, [orderIds]);
    await q(`delete from auth.users where lower(email) = any($1)`, [emails.map((e) => e.toLowerCase())]);
    await q(`delete from products where id = any($1)`, [[courseId, docId]]);
  } finally {
    await app.close();
    await pool.end();
    await mock.close();
  }
  if (fallbackUsed.size) console.warn('[functions tests] auth/admin.ts chưa triển khai → dùng bản giả cho:', [...fallbackUsed].join(', '));
});

describe('sepay-webhook: xác thực', () => {
  it('thiếu / sai Apikey → 401', async () => {
    const p = sepayPayload('ZIZIAAAAAA', 1);
    expect(await hook(p, null)).toEqual({ status: 401, body: { success: false, error: 'unauthorized' } });
    expect((await hook(p, 'Apikey sai-khoa')).status).toBe(401);
    expect((await hook(p, `Apikey ${KEY}x`)).status).toBe(401);
    expect(await logFor(p.id)).toBeNull();
  });
  it('Bearer cũng được chấp nhận; alias /api/webhooks/sepay', async () => {
    const p = sepayPayload(null, 1000, { content: 'chuyen tien an trua' });
    expect(await hook(p, `Bearer ${KEY}`, '/api/webhooks/sepay')).toEqual({ status: 200, body: { success: true } });
    expect((await logFor(p.id))!.note).toBe('no_order_code_in_content');
  });
  it('khoá cấu hình rỗng → từ chối tất cả (401)', async () => {
    const saved = config.sepayWebhookKey;
    config.sepayWebhookKey = '';
    try {
      expect((await hook(sepayPayload('ZIZIAAAAAA', 1), 'Apikey ')).status).toBe(401);
      expect((await hook(sepayPayload('ZIZIAAAAAA', 1), null)).status).toBe(401);
    } finally { config.sepayWebhookKey = saved; }
  });
  it('GET → 405', async () => {
    const r = await app.inject({ method: 'GET', url: '/functions/v1/sepay-webhook' });
    expect(r.statusCode).toBe(405);
    expect(r.body).toBe('method');
  });
});

describe('sepay-webhook: luồng thanh toán', () => {
  it('khách mới: paid + enrollment + đúng 1 mail tài khoản (có mật khẩu) + CAPI', async () => {
    const o = await makeOrder({ name: 'Lan' });
    const p = sepayPayload(o.code, 538920);
    const capiBefore = mock.capi.length;
    expect(await hook(p)).toEqual({ status: 200, body: { success: true } });

    const ord = await one(`select status::text, user_id, sepay_txn_id, paid_at from orders where id = $1`, [o.id]);
    expect(ord).toMatchObject({ status: 'paid', sepay_txn_id: String(p.id) });
    expect(ord.paid_at).toBeTruthy();
    expect(ord.user_id).toBeTruthy();
    const enr = await q(`select user_id, product_id, granted_by from enrollments where order_id = $1`, [o.id]);
    expect(enr).toEqual([{ user_id: ord.user_id, product_id: courseId, granted_by: 'purchase' }]);

    const mails = mock.emailsTo(o.email);
    expect(mails).toHaveLength(1);
    expect(mails[0].body.subject).toBe(`✅ Tài khoản học "FNT Khoá ${tag}" đã sẵn sàng`);
    expect(mails[0].body.from).toBe('ZiZi Test <test@example.test>');
    expect(mails[0].headers.authorization).toBe('Bearer re_test_key');
    const pass = /Mật khẩu<\/td><td[^>]*><b>([^<]+)<\/b>/.exec(mails[0].body.html)?.[1];
    expect(pass).toMatch(/^Zi[A-Z][a-z]{2}\d{2}[a-z]\d{2}$/);
    expect(mails[0].body.html).toContain('Chào Lan');
    expect(mails[0].body.html).toContain('https://zizi.test/#dang-nhap');
    const u = await one(`select encrypted_password from auth.users where id = $1`, [ord.user_id]);
    expect(bcrypt.compareSync(pass!, u.encrypted_password)).toBe(true);

    // CAPI Purchase
    expect(mock.capi.length).toBe(capiBefore + 1);
    const cap = mock.capi[mock.capi.length - 1];
    expect(cap.path).toBe('/v21.0/1234567890/events?access_token=capi_test_token');
    const ev = cap.body.data[0];
    expect(ev).toMatchObject({
      event_name: 'Purchase', event_id: o.code, action_source: 'website', event_source_url: 'https://zizi.test/hsk1',
      user_data: { fbp: 'fb.1.111.222', fbc: 'fb.1.111.abc', client_ip_address: '203.0.113.5', client_user_agent: 'UA/1' },
      custom_data: { currency: 'VND', value: 538920, content_type: 'product' },
    });
    expect(ev.user_data.em[0]).toMatch(/^[0-9a-f]{64}$/);

    const log = await logFor(p.id);
    expect(log!.matched_order).toBe(o.id);
    expect(log!.note).toMatch(/^user_created; order_paid; capi:200:.*; enrolled:1; mail_sent$/);

    // Gửi lại y hệt → already_processed, không mail thêm
    expect(await hook(p)).toEqual({ status: 200, body: { success: true } });
    expect((await logFor(p.id))!.note).toBe(`already_processed:${p.id}`);
    expect(mock.emailsTo(o.email)).toHaveLength(1);
  });

  it('khách đã có tài khoản: mail mở khoá, KHÔNG đổi mật khẩu', async () => {
    const email = testEmail('exist');
    const cu = await adminCreateUser({ email, password: 'MatKhauCu123', emailConfirm: true, userMetadata: { full_name: 'Cũ' } });
    if (!('user' in cu)) throw new Error('create user failed');
    const before = (await one(`select encrypted_password from auth.users where id = $1`, [cu.user.id])).encrypted_password;
    const o = await makeOrder({ email });
    const p = sepayPayload(null, 600000, { content: `Thanh toan ${o.code} cam on` });
    expect(await hook(p)).toEqual({ status: 200, body: { success: true } });
    expect((await one(`select user_id from orders where id = $1`, [o.id])).user_id).toBe(cu.user.id);
    expect((await one(`select encrypted_password from auth.users where id = $1`, [cu.user.id])).encrypted_password).toBe(before);
    expect(await enrollmentsOf(o.id)).toHaveLength(1);
    const mails = mock.emailsTo(email);
    expect(mails).toHaveLength(1);
    expect(mails[0].body.subject).toBe(`✅ Đã mở khoá "FNT Khoá ${tag}" cho tài khoản của bạn`);
    expect(mails[0].body.html).not.toContain('Mật khẩu</td>');
    expect((await logFor(p.id))!.note).toMatch(/^user_exists:.*; order_paid; capi:200:.*; enrolled:1; mail_sent$/);
  });

  it('thiếu tiền → review, không cấp quyền, không mail', async () => {
    const o = await makeOrder();
    const p = sepayPayload(o.code, 500000);
    expect(await hook(p)).toEqual({ status: 200, body: { success: true } });
    expect((await one(`select status::text from orders where id = $1`, [o.id])).status).toBe('review');
    expect(await enrollmentsOf(o.id)).toHaveLength(0);
    expect(mock.emailsTo(o.email)).toHaveLength(0);
    expect((await logFor(p.id))!.note).toBe('underpaid:500000<538920');
  });

  it('mã đơn không tồn tại → 200 order_not_found', async () => {
    const p = sepayPayload('ZIZI000000', 538920);
    expect(await hook(p)).toEqual({ status: 200, body: { success: true } });
    expect(await logFor(p.id)).toEqual({ note: 'order_not_found:ZIZI000000', matched_order: null });
  });

  it("transferType 'out' → skip:not_incoming", async () => {
    const o = await makeOrder();
    const p = sepayPayload(o.code, 538920, { transferType: 'out' });
    expect(await hook(p)).toEqual({ status: 200, body: { success: true } });
    expect((await logFor(p.id))!.note).toBe('skip:not_incoming');
    expect((await one(`select status::text from orders where id = $1`, [o.id])).status).toBe('pending');
  });

  it('đơn đã paid (giao dịch khác) → order_already_paid', async () => {
    const o = await makeOrder();
    await hook(sepayPayload(o.code, 538920));
    const p2 = sepayPayload(o.code, 538920);
    expect(await hook(p2)).toEqual({ status: 200, body: { success: true } });
    expect((await logFor(p2.id))!.note).toBe('order_already_paid');
    expect(mock.emailsTo(o.email)).toHaveLength(1);
  });

  it('2 webhook đồng thời (2 id khác nhau, cùng đơn) → chỉ 1 lần cấp quyền + 1 mail', async () => {
    const o = await makeOrder();
    const p1 = sepayPayload(o.code, 538920);
    const p2 = sepayPayload(o.code, 538920);
    const rs = await Promise.all([hook(p1), hook(p2)]);
    expect(rs.map((r) => r.status)).toEqual([200, 200]);
    expect(await enrollmentsOf(o.id)).toHaveLength(1);
    expect(mock.emailsTo(o.email)).toHaveLength(1);
    const notes = [(await logFor(p1.id))!.note, (await logFor(p2.id))!.note];
    expect(notes.filter((n) => n === 'order_already_paid')).toHaveLength(1);
    expect(notes.filter((n) => n.includes('enrolled:1; mail_sent'))).toHaveLength(1);
    const ord = await one(`select sepay_txn_id from orders where id = $1`, [o.id]);
    expect([String(p1.id), String(p2.id)]).toContain(ord.sepay_txn_id);
  });

  it('giỏ hàng: món bản cứng không được cấp quyền; tên khoá "+N khoá khác"', async () => {
    const o = await makeOrder({
      amount: 800000,
      items: [
        { product_id: docId, name: `FNT Sách ${tag}`, variant: 'hard', price: 219000, type: 'doc', schedule: '' },
        { product_id: courseId, name: `FNT Khoá ${tag}`, variant: 'course', price: 499000, type: 'video', schedule: '' },
      ],
    });
    const p = sepayPayload(o.code, 800000);
    expect(await hook(p)).toEqual({ status: 200, body: { success: true } });
    expect(await enrollmentsOf(o.id)).toEqual([{ product_id: courseId }]);
    expect(mock.emailsTo(o.email)[0].body.subject).toBe(`✅ Tài khoản học "FNT Sách ${tag} +1 khoá khác" đã sẵn sàng`);
  });

  it('FB chưa cấu hình → capi_skip:no_config, không gọi Graph', async () => {
    const saved = config.fbPixelId;
    config.fbPixelId = '';
    try {
      const o = await makeOrder();
      const before = mock.capi.length;
      const p = sepayPayload(o.code, 538920);
      await hook(p);
      expect(mock.capi.length).toBe(before);
      expect((await logFor(p.id))!.note).toContain('order_paid; capi_skip:no_config; enrolled:1');
    } finally { config.fbPixelId = saved; }
  });

  it('Resend lỗi → mail_fail:status:... nhưng vẫn 200', async () => {
    mock.state.mailStatus = 422;
    try {
      const o = await makeOrder();
      const p = sepayPayload(o.code, 538920);
      expect(await hook(p)).toEqual({ status: 200, body: { success: true } });
      expect((await logFor(p.id))!.note).toMatch(/; mail_fail:422:.*mock error/);
    } finally { mock.state.mailStatus = 200; }
  });
});
