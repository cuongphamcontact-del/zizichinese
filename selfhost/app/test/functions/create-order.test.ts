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

const app = await buildApp();
const tag = rnd(4);
const slug = `fnt-course-${tag}`;
const docSlug = `fnt-doc-${tag}`;
const coupon = `FNT${tag.toUpperCase()}`;
const BANK = { bank: 'MB', account_no: '0999888777', account_name: 'ZIZI TEST' };
let productId = '';
let docId = '';
let origBank: { exists: boolean; value: any } = { exists: false, value: null };
const createdCodes: string[] = [];

async function setBank(value: any) {
  const r = await q(`update settings set value = $1::jsonb where key = 'bank_info' returning key`, [JSON.stringify(value)]);
  if (!r.length) await q(`insert into settings (key, value) values ('bank_info', $1::jsonb)`, [JSON.stringify(value)]);
}
async function post(body: unknown, headers: Record<string, string> = {}) {
  const r = await app.inject({ method: 'POST', url: '/functions/v1/create-order', payload: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
  const j = r.json();
  if (j.code) createdCodes.push(j.code);
  return { status: r.statusCode, body: j, headers: r.headers };
}

beforeAll(async () => {
  await app.ready();
  const row = await one<{ value: any }>(`select value from settings where key = 'bank_info'`);
  origBank = { exists: !!row, value: row?.value ?? null };
  productId = (await one<{ id: string }>(
    `insert into products (type, name, slug, price, published) values ('video', 'FNT Khoá ' || $2, $1, 499000, true) returning id`, [slug, tag]))!.id;
  docId = (await one<{ id: string }>(
    `insert into products (type, name, slug, price, hard_price, ship_fee, has_soft, has_hard, published)
     values ('doc', 'FNT Sách ' || $2, $1, 99000, 189000, 30000, true, true, true) returning id`, [docSlug, tag]))!.id;
  await q(`insert into discounts (code, kind, value, max_uses) values ($1, 'percent', 15, 1)`, [coupon]);
});

afterAll(async () => {
  try {
    if (origBank.exists) await q(`update settings set value = $1::jsonb where key = 'bank_info'`, [JSON.stringify(origBank.value)]);
    else await q(`delete from settings where key = 'bank_info'`);
    if (createdCodes.length) await q(`delete from orders where code = any($1)`, [createdCodes]);
    await q(`delete from orders where product_id = any($1)`, [[productId, docId]]);
    await q(`delete from products where id = any($1)`, [[productId, docId]]);
    await q(`delete from discounts where code = $1`, [coupon]);
  } finally {
    await app.close();
    await pool.end();
    await mock.close();
  }
});

describe('create-order', () => {
  it('OPTIONS → ok + CORS', async () => {
    const r = await app.inject({ method: 'OPTIONS', url: '/functions/v1/create-order' });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe('ok');
    expect(r.headers['access-control-allow-origin']).toBe('*');
    expect(r.headers['access-control-allow-headers']).toBe('authorization, x-client-info, apikey, content-type');
    expect(r.headers['access-control-allow-methods']).toBe('POST, GET, OPTIONS');
  });

  it('GET → 405 method', async () => {
    const r = await app.inject({ method: 'GET', url: '/functions/v1/create-order' });
    expect(r.statusCode).toBe(405);
    expect(r.json()).toEqual({ error: 'method' });
  });

  it('503 bank_not_configured (bank rỗng)', async () => {
    const configured = origBank.value?.bank && origBank.value?.account_no;
    if (configured) await setBank({ bank: '', account_no: '', account_name: 'ZIZI CHINESE' });
    try {
      const r = await post({ email: testEmail('co'), slug });
      expect(r.status).toBe(503);
      expect(r.body).toEqual({ error: 'bank_not_configured', message: 'Chưa cấu hình tài khoản ngân hàng nhận tiền.' });
    } finally {
      if (configured) await setBank(origBank.value);
    }
    await setBank(BANK);   // các test sau cần ngân hàng
  });

  it('400 email_invalid', async () => {
    const r = await post({ email: 'khong-phai-email', slug });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'email_invalid', message: 'Email không hợp lệ.' });
  });

  it('404 product_not_found (slug lạ, id không phải uuid)', async () => {
    const r = await post({ email: testEmail('co'), slug: 'khong-ton-tai-' + tag });
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: 'product_not_found', message: 'Không có sản phẩm hợp lệ.' });
    const r2 = await post({ email: testEmail('co'), product_id: 'not-a-uuid' });
    expect(r2.status).toBe(404);
  });

  it('single item: amount = price * 1.08, QR, cột lưu đúng', async () => {
    const email = testEmail('co').toUpperCase();
    const r = await post({
      email, name: 'Khách Test', phone: '0901', slug, source: 'fb-ads', fbp: 'fb.1.1.1', fbc: 'fb.1.1.abc',
      event_source_url: 'https://zizi.test/hsk1', zalo_name: 'Zalo T', want_invoice: true,
      invoice: { company: 'Cty A', tax: '0101', address: 'HN', email: 'ketoan@a.vn' },
    }, { 'user-agent': 'UA-Test', 'x-forwarded-for': '203.0.113.9, 10.0.0.1' });
    expect(r.status).toBe(200);
    const b = r.body;
    expect(b.code).toMatch(/^ZIZI[0-9A-Z]{6}$/);
    expect(b).toMatchObject({
      ok: true, amount: 538920, base_amount: 499000, discount: 0, net_amount: 499000, vat: 39920, vat_rate: 0.08,
      bank: BANK, product: { name: `FNT Khoá ${tag}`, type: 'video' }, coupon: null,
      items: [{ name: `FNT Khoá ${tag}`, price: 499000, variant: 'course' }],
    });
    expect(b.qr_url).toBe(`https://img.vietqr.io/image/MB-0999888777-compact2.png?amount=538920&addInfo=${b.code}&accountName=ZIZI%20TEST`);
    expect(r.headers['access-control-allow-origin']).toBe('*');
    const o = await one(`select * from orders where code = $1`, [b.code]);
    expect(o).toMatchObject({
      product_id: productId, customer_name: 'Khách Test', customer_email: email.toLowerCase(), customer_phone: '0901',
      shipping_address: null, variant: 'course', amount: 538920, ship_fee: 0, status: 'pending', source: 'auto', channel: 'fb-ads',
      fbp: 'fb.1.1.1', fbc: 'fb.1.1.abc', client_ua: 'UA-Test', client_ip: '203.0.113.9', event_source_url: 'https://zizi.test/hsk1',
      zalo_name: 'Zalo T', want_invoice: true, invoice_info: { company: 'Cty A', tax: '0101', address: 'HN', email: 'ketoan@a.vn' },
    });
    expect(o.items).toEqual([{ product_id: productId, name: `FNT Khoá ${tag}`, variant: 'course', price: 499000, type: 'video', schedule: '' }]);
  });

  it('cart: doc hard + ship + coupon 15% (max_uses=1, tăng used_count nguyên tử)', async () => {
    const r = await post({
      email: testEmail('co'), address: '1 Phố Huế', coupon: coupon.toLowerCase(),
      items: [{ slug: docSlug, variant: 'hard' }, { product_id: productId }],
    });
    expect(r.status).toBe(200);
    const base = 189000 + 30000 + 499000;
    const discount = Math.round(base * 15 / 100);
    const net = base - discount;
    const vat = Math.round(net * 0.08);
    expect(r.body).toMatchObject({
      base_amount: base, discount, net_amount: net, vat, amount: net + vat,
      coupon: { code: coupon, kind: 'percent', value: 15 },
      product: { name: `FNT Sách ${tag} +1 món`, type: 'doc' },
    });
    const o = await one(`select * from orders where code = $1`, [r.body.code]);
    expect(o).toMatchObject({ variant: 'hard', ship_fee: 30000, shipping_address: '1 Phố Huế', channel: 'web', product_id: docId });
    expect((await one(`select used_count from discounts where code = $1`, [coupon])).used_count).toBe(1);

    // Hết lượt → không giảm nữa
    const r2 = await post({ email: testEmail('co'), slug, coupon });
    expect(r2.body).toMatchObject({ discount: 0, coupon: null, amount: 538920 });
  });

  it('unpublished product → 404', async () => {
    await q(`update products set published = false where id = $1`, [productId]);
    try {
      const r = await post({ email: testEmail('co'), slug });
      expect(r.status).toBe(404);
    } finally {
      await q(`update products set published = true where id = $1`, [productId]);
    }
  });

  it('body không phải JSON → coi như {} (email_invalid)', async () => {
    const r = await app.inject({ method: 'POST', url: '/functions/v1/create-order', payload: 'not json', headers: { 'content-type': 'text/plain' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('email_invalid');
  });
});
